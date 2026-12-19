import { formatResponse } from "../prompts/responses";
import { BaseTool } from "./BaseTool";
export class ScheduleTool extends BaseTool {
    name = "schedule";
    async execute(params, task, callbacks) {
        const { askApproval, handleError, pushToolResult } = callbacks;
        const provider = task.providerRef.deref();
        const scheduleService = provider?.getScheduleService?.();
        if (!scheduleService) {
            task.didToolFailInCurrentTurn = true;
            pushToolResult(formatResponse.toolError("ScheduleService is unavailable in this host."));
            return;
        }
        try {
            if (params.action === "list") {
                const jobs = scheduleService.list();
                if (jobs.length === 0) {
                    pushToolResult("No active scheduled timers or cron jobs.");
                    return;
                }
                const lines = jobs.map((j) => `- ${j.id} [${j.kind}${j.cronExpression ? ` ${j.cronExpression}` : ` ${j.delaySeconds}s`}] next=${new Date(j.nextRunAt).toISOString()} runs=${j.runCount}${j.maxIterations ? `/${j.maxIterations}` : ""}: ${j.prompt}`);
                pushToolResult(`Active schedules:\n${lines.join("\n")}`);
                return;
            }
            if (params.action === "cancel") {
                const id = params.schedule_id?.trim();
                if (!id) {
                    task.didToolFailInCurrentTurn = true;
                    pushToolResult(await task.sayAndCreateMissingParamError("schedule", "schedule_id"));
                    return;
                }
                const removed = await scheduleService.cancel(id);
                pushToolResult(removed ? `Cancelled schedule '${id}'.` : `Schedule '${id}' was not found.`);
                return;
            }
            if (params.action === "create") {
                const prompt = params.prompt?.trim();
                if (!prompt) {
                    task.didToolFailInCurrentTurn = true;
                    pushToolResult(await task.sayAndCreateMissingParamError("schedule", "prompt"));
                    return;
                }
                const approvalPayload = JSON.stringify({
                    tool: "schedule",
                    action: "create",
                    prompt,
                    delaySeconds: params.delay_seconds ?? undefined,
                    cronExpression: params.cron_expression ?? undefined,
                    maxIterations: params.max_iterations ?? undefined,
                });
                const isCron = Boolean(params.cron_expression?.trim());
                // Force explicit user approval for recurring cron jobs; timers follow standard tool approval.
                const approved = await askApproval("tool", approvalPayload, undefined, isCron);
                if (!approved) {
                    return;
                }
                const created = await scheduleService.create({
                    prompt,
                    delaySeconds: params.delay_seconds ?? undefined,
                    cronExpression: params.cron_expression ?? undefined,
                    maxIterations: params.max_iterations ?? undefined,
                    taskId: task.taskId,
                });
                pushToolResult(`Scheduled ${created.kind} '${created.id}'. Next run: ${new Date(created.nextRunAt).toISOString()}.`);
                return;
            }
            task.didToolFailInCurrentTurn = true;
            pushToolResult(formatResponse.toolError(`Unsupported schedule action '${String(params.action)}'.`));
        }
        catch (error) {
            task.recordToolError("schedule");
            task.didToolFailInCurrentTurn = true;
            await handleError("managing schedule", error);
        }
    }
    async handlePartial(task, block) {
        const args = block.nativeArgs;
        await task
            .ask("tool", JSON.stringify({
            tool: "schedule",
            action: args?.action ?? block.params.action ?? "create",
            prompt: args?.prompt ?? "",
        }), block.partial)
            .catch(() => { });
    }
}
export const scheduleTool = new ScheduleTool();
//# sourceMappingURL=ScheduleTool.js.map