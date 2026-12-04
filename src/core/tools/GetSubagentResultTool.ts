import type { SubagentRunSnapshot } from "@roo-code/types"

import { formatResponse } from "../prompts/responses"
import { formatSubagentOutcome } from "../subagents/formatSubagentResult"
import type { SubagentToolOutcome } from "../subagents/types"
import { Task } from "../task/Task"
import { BaseTool, ToolCallbacks } from "./BaseTool"

interface GetSubagentResultParams {
	run_id: string
}

/** Builds the parent-facing result when the manager kept only the snapshot. */
function outcomeFromSnapshot(snapshot: SubagentRunSnapshot): SubagentToolOutcome {
	return {
		runId: snapshot.runId,
		agentName: snapshot.agentName,
		status: snapshot.status,
		summary: snapshot.summary ?? "",
		error: snapshot.error,
		partial: snapshot.partial,
		filesRead: snapshot.filesRead,
		filesModified: snapshot.filesModified,
		durationMs: snapshot.durationMs,
		toolCallCount: snapshot.toolCallCount,
		tokenUsage: snapshot.tokenUsage,
		worktree: snapshot.worktree,
	}
}

/**
 * Reads the status and final result of a background subagent run.
 *
 * The spawn call returns before the child finishes, so this tool is the
 * parent's result channel. It never waits: an active run reports its status
 * and the parent polls again on a later turn.
 */
export class GetSubagentResultTool extends BaseTool<"get_subagent_result"> {
	readonly name = "get_subagent_result" as const

	async execute(params: GetSubagentResultParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { run_id } = params
		const { pushToolResult } = callbacks

		// The tool is filtered out of a child's tool set; enforce the flat
		// hierarchy at execution too, in case a provider hands it back.
		if (task.subagent) {
			pushToolResult(formatResponse.toolError("A subagent cannot read subagent results."))
			return
		}

		if (!run_id) {
			task.consecutiveMistakeCount++
			task.recordToolError("get_subagent_result")
			pushToolResult(await task.sayAndCreateMissingParamError("get_subagent_result", "run_id"))
			return
		}

		const provider = task.providerRef.deref()

		if (!provider) {
			pushToolResult(formatResponse.toolError("Provider reference lost"))
			return
		}

		if (provider.contextProxy?.getValue("subagentsEnabled") !== true) {
			pushToolResult(formatResponse.toolError("Subagents are disabled. Turn them on in Settings > Subagents."))
			return
		}

		const manager = provider.getSubagentManager?.()

		if (!manager) {
			pushToolResult(formatResponse.toolError("Subagents are not available in this window."))
			return
		}

		const run = manager.getRunResult(run_id, task.taskId)

		if (!run) {
			pushToolResult(
				formatResponse.toolError(
					`Unknown subagent run "${run_id}". It may have been cancelled, or the window reloaded before the run finished.`,
				),
			)
			return
		}

		const { snapshot } = run

		if (snapshot.status === "queued" || snapshot.status === "running") {
			const action = snapshot.currentAction ? ` Current action: ${snapshot.currentAction}.` : ""
			pushToolResult(
				`Subagent "${snapshot.agentName}" is still ${snapshot.status} (run_id: ${run_id}).${action} ` +
					"Continue other work and call get_subagent_result again later.",
			)
			return
		}

		task.consecutiveMistakeCount = 0
		pushToolResult(formatSubagentOutcome(run.outcome ?? outcomeFromSnapshot(snapshot)))
	}
}

export const getSubagentResultTool = new GetSubagentResultTool()
