import type OpenAI from "openai"

/**
 * Native tool definition for `get_subagent_result`.
 *
 * Spawned subagents run in the background, so the parent reads their outcome
 * through this polling tool instead of waiting on the spawn call.
 */
const getSubagentResult: OpenAI.Chat.ChatCompletionTool = {
	type: "function",
	function: {
		name: "get_subagent_result",
		// Not strict: `run_id` is the only argument, and strict mode adds no
		// value for a single required string. Same rationale as `spawn_subagent`.
		description:
			"Read the status and final summary of a subagent started with spawn_subagent. This call returns immediately. While the run is still active the result says it is running; continue other work and call again later. When the run has finished, the result holds the final summary, files read or modified, and any error. Pass the run_id returned by spawn_subagent.",
		parameters: {
			type: "object",
			properties: {
				run_id: {
					type: "string",
					description: "The run_id that spawn_subagent returned for this subagent run.",
				},
			},
			required: ["run_id"],
			additionalProperties: false,
		},
	},
}

export default getSubagentResult
