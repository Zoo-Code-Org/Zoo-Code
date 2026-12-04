import crypto from "crypto"

import type { SubagentSpawnRequest, SubagentToolOutcome } from "../subagents/types"
import type { SpawnSubagentParams as ManagerSpawnParams } from "../subagents/SubagentManager"

import { Task } from "../task/Task"
import { BaseTool, ToolCallbacks } from "./BaseTool"
import type { ToolUse } from "../../shared/tools"
import { formatResponse } from "../prompts/responses"
import { sanitizeToolUseId } from "../../utils/tool-id"

interface SpawnSubagentToolParams {
	agent: string
	description: string
	prompt: string
	model?: string
	isolation?: "none" | "worktree"
}

/**
 * `spawn_subagent` starts one headless child in the background and returns
 * immediately with the run id.
 *
 * The child's output never enters this conversation directly. The parent reads
 * the final result later with `get_subagent_result`.
 */
export class SubagentTool extends BaseTool<"spawn_subagent"> {
	readonly name = "spawn_subagent" as const

	async execute(params: SpawnSubagentToolParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { agent, description, prompt, model, isolation } = params
		const { pushToolResult, toolCallId } = callbacks

		if (task.subagent) {
			// Flat two-level hierarchy: a child can never spawn another child.
			pushToolResult(formatResponse.toolError("A subagent cannot spawn another subagent."))
			return
		}

		if (!agent || !description || !prompt) {
			task.consecutiveMistakeCount++
			task.recordToolError("spawn_subagent")
			const missing = !agent ? "agent" : !description ? "description" : "prompt"
			pushToolResult(await task.sayAndCreateMissingParamError("spawn_subagent", missing))
			return
		}

		const provider = task.providerRef.deref()

		if (!provider) {
			pushToolResult(formatResponse.toolError("Provider reference lost"))
			return
		}

		// The prompt omits the tool when the feature is off; enforce the same
		// flag at execution so a hallucinated call cannot start a child run.
		if (provider.contextProxy?.getValue("subagentsEnabled") !== true) {
			pushToolResult(formatResponse.toolError("Subagents are disabled. Turn them on in Settings > Subagents."))
			return
		}

		const manager = provider.getSubagentManager?.()
		const registry = provider.getSubagentRegistry?.()

		if (!manager || !registry) {
			pushToolResult(formatResponse.toolError("Subagents are not available in this window."))
			return
		}

		const definition = registry.get(agent)

		if (!definition) {
			task.consecutiveMistakeCount++
			task.recordToolError("spawn_subagent")
			const available = registry
				.getAll()
				.map(({ name }) => name)
				.join(", ")
			pushToolResult(
				formatResponse.toolError(`Unknown subagent "${agent}". Available agents: ${available || "(none)"}.`),
			)
			return
		}

		// The run id doubles as the child's storage directory name, history row id
		// and worktree path segment. Provider tool-call ids repeat across
		// requests (native Ollama restarts its index at zero), so a random suffix
		// keeps every spawn distinct. The tool-use id stays the provider's value
		// for result pairing.
		const runId = sanitizeToolUseId(`${toolCallId}-${crypto.randomUUID()}`)
		const groupId = task.getSubagentGroupId(runId)
		const request: SubagentSpawnRequest = { agent, description, prompt, model, isolation }

		const spawnParams: ManagerSpawnParams = {
			parentTask: task,
			definition,
			request,
			runId,
			groupId,
			toolUseId: toolCallId,
		}

		let promise: Promise<SubagentToolOutcome>

		try {
			promise = manager.spawn(spawnParams)
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			pushToolResult(formatResponse.toolError(message))
			return
		}

		// The parent never awaits the run. Keep a rejection observer so a
		// failure that escapes the manager cannot become an unhandled rejection.
		void promise.catch((error) => {
			provider.log?.(`[subagent] run ${runId} failed: ${error instanceof Error ? error.message : String(error)}`)
		})

		task.consecutiveMistakeCount = 0

		// Only the leader row renders, and it renders the whole group card.
		// A row per spawn would leave an empty block for every follower.
		if (runId === groupId) {
			await task.say(
				"tool",
				JSON.stringify({
					tool: "spawnSubagent",
					runId,
					groupId,
					agentName: definition.name,
					modelId: request.model ?? definition.model ?? "inherit",
					runStatus: "queued",
				}),
			)
		}

		pushToolResult(
			[
				`Subagent "${definition.name}" started in the background (run_id: ${runId}).`,
				"Its tool output stays out of this conversation.",
				`Call get_subagent_result with run_id "${runId}" to read its status and final summary.`,
			].join("\n"),
		)
	}

	override async handlePartial(_task: Task, _block: ToolUse<"spawn_subagent">): Promise<void> {
		// The group card appears once the complete call is dispatched; partial
		// spawns would create duplicate rows for one run.
	}
}

export const subagentTool = new SubagentTool()
