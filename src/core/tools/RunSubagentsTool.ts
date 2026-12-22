import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import {
	MAX_PARALLEL_SUBAGENTS,
	DEFAULT_SUBAGENT_MAX_TURNS,
	MAX_SUBAGENT_TURNS,
} from "../prompts/tools/native-tools/run_subagents"
import {
	normalizeSubagentAccess,
	normalizeSubagentWorkspace,
	runParallelSubagents,
	type SubagentBrief,
} from "../subagents/SubagentManager"
import type { ToolUse } from "../../shared/tools"
import type { SubagentItemState } from "@roo-code/types"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface RunSubagentsParams {
	tasks: SubagentBrief[]
	max_turns?: number | null
}

function buildInitialStates(tasks: SubagentBrief[], maxTurns: number): SubagentItemState[] {
	return tasks.map((brief, idx) => {
		const access = normalizeSubagentAccess(brief.access)
		const workspace = normalizeSubagentWorkspace(access, brief.workspace)
		return {
			id: `preview-${idx + 1}`,
			role: brief.role.trim(),
			access,
			workspace,
			status: "queued",
			turns: 0,
			maxTurns,
		}
	})
}

export class RunSubagentsTool extends BaseTool<"run_subagents"> {
	readonly name = "run_subagents" as const

	async execute(params: RunSubagentsParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { tasks, max_turns } = params
		const { askApproval, handleError, pushToolResult } = callbacks

		const recordError = async (message: string): Promise<void> => {
			task.consecutiveMistakeCount++
			task.recordToolError("run_subagents")
			task.didToolFailInCurrentTurn = true
			await task.say("error", message)
			pushToolResult(formatResponse.toolError(message))
		}

		try {
			if (!Array.isArray(tasks) || tasks.length === 0) {
				task.consecutiveMistakeCount++
				task.recordToolError("run_subagents")
				task.didToolFailInCurrentTurn = true
				pushToolResult(await task.sayAndCreateMissingParamError("run_subagents", "tasks"))
				return
			}

			if (tasks.length > MAX_PARALLEL_SUBAGENTS) {
				await recordError(
					`Too many parallel subagents requested (${tasks.length}). Maximum allowed is ${MAX_PARALLEL_SUBAGENTS}.`,
				)
				return
			}

			for (let i = 0; i < tasks.length; i++) {
				const item = tasks[i]
				if (!item || typeof item.role !== "string" || !item.role.trim()) {
					await recordError(`Subagent at index ${i} is missing a non-empty 'role'.`)
					return
				}
				if (typeof item.prompt !== "string" || !item.prompt.trim()) {
					await recordError(`Subagent '${item.role}' is missing a non-empty 'prompt'.`)
					return
				}
			}

			const boundedMaxTurns =
				typeof max_turns === "number" && Number.isFinite(max_turns)
					? Math.min(MAX_SUBAGENT_TURNS, Math.max(1, Math.floor(max_turns)))
					: DEFAULT_SUBAGENT_MAX_TURNS

			task.consecutiveMistakeCount = 0

			const approvalPayload = JSON.stringify({
				tool: "runSubagents",
				subagents: buildInitialStates(tasks, boundedMaxTurns),
			})

			const didApprove = await askApproval("tool", approvalPayload)
			if (!didApprove) {
				return
			}

			const states = await runParallelSubagents({
				briefs: tasks,
				parentTask: task,
				maxTurns: boundedMaxTurns,
				onProgress: (liveStates) => {
					if (task.abort || task.abandoned) return
					void task
						.say(
							"tool",
							JSON.stringify({
								tool: "runSubagents",
								subagents: liveStates,
							}),
							undefined,
							true,
						)
						.catch(() => {})
				},
			})

			await task.say(
				"tool",
				JSON.stringify({
					tool: "runSubagents",
					subagents: states,
				}),
				undefined,
				false,
			)

			const formattedReport = states
				.map((s) => {
					const lines = [
						`### Subagent: ${s.role} [id=${s.id}] (${s.status}, ${s.access}, turns: ${s.turns}/${s.maxTurns})`,
					]
					if (s.branch && s.worktreePath) {
						lines.push(`Isolated worktree: branch=${s.branch}, path=${s.worktreePath}`)
					}
					if (s.changedFiles && s.changedFiles.length > 0) {
						lines.push(`Changed files:\n${s.changedFiles.map((f) => `- ${f}`).join("\n")}`)
					}
					if (s.summary) {
						lines.push(s.summary)
					}
					if (s.error) {
						lines.push(`Error: ${s.error}`)
					}
					return lines.join("\n")
				})
				.join("\n\n---\n\n")

			pushToolResult(formatResponse.toolResult(formattedReport))
		} catch (error) {
			await handleError("running subagents", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"run_subagents">): Promise<void> {
		const rawTasks = Array.isArray(block.nativeArgs?.tasks) ? block.nativeArgs.tasks : []
		const previewStates: SubagentItemState[] = rawTasks.slice(0, MAX_PARALLEL_SUBAGENTS).map((item, idx) => {
			const access = normalizeSubagentAccess(item?.access)
			return {
				id: `partial-${idx + 1}`,
				role: typeof item?.role === "string" && item.role.trim() ? item.role : `Subagent ${idx + 1}`,
				access,
				workspace: normalizeSubagentWorkspace(access, item?.workspace),
				status: "queued",
				turns: 0,
				maxTurns: DEFAULT_SUBAGENT_MAX_TURNS,
			}
		})

		await task
			.ask(
				"tool",
				JSON.stringify({
					tool: "runSubagents",
					subagents: previewStates,
				}),
				block.partial,
			)
			.catch(() => {})
	}
}

export const runSubagentsTool = new RunSubagentsTool()
