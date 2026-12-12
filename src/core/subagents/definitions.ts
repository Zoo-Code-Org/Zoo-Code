import type OpenAI from "openai"
import type { subagentTools } from "../../shared/tools"

function tool(
	name: (typeof subagentTools)[number],
	description: string,
	properties: Record<string, unknown>,
): OpenAI.Chat.ChatCompletionFunctionTool {
	return {
		type: "function",
		function: {
			name,
			description,
			strict: true,
			parameters: { type: "object", properties, required: Object.keys(properties), additionalProperties: false },
		},
	}
}

const ids = { type: "array", items: { type: "string" } }
export const agentDefinitions = [
	tool(
		"spawn_agent",
		"Start one read-only agent in the background. " +
			"For broad project analysis, use this tool early to investigate independent questions in parallel. " +
			"For example, ask one agent to trace the main data flow and another to check test coverage. " +
			"Map the architecture yourself while they work. " +
			"Use the same approach for independent parts of code reviews and bug investigations. " +
			"Handle simple lookups yourself. Use new_task for serial delegation. " +
			"Agents cannot edit files or run commands. Workspace reads require automatic read approval. " +
			"Keep each returned ID. Collect the findings with wait_agent and combine them in your answer.",
		{
			message: {
				type: "string",
				description:
					"Give one self-contained question, relevant paths or context, and the evidence to return. " +
					"Each agent needs a distinct scope. Ask for file references.",
			},
			title: {
				type: ["string", "null"],
				description: "Give the run a short, distinct name for the monitor, or use null.",
			},
		},
	),
	tool(
		"get_agent_status",
		"Check progress without waiting. Use wait_agent when you need a result before you can continue.",
		{
			ids: {
				...ids,
				description:
					"Supply up to 8 IDs from spawn_agent. Use [] to list this task's runs with short output previews.",
			},
		},
	),
	tool(
		"wait_agent",
		"Wait for results when you have no independent work left. Check each agent's state before using its output. " +
			"A timeout leaves agents active. If timedOut is true, wait again for unfinished IDs as needed.",
		{
			ids: { ...ids, description: "Supply 1 to 8 IDs from spawn_agent." },
			mode: {
				type: "string",
				enum: ["any", "all"],
				description: "Use 'any' for the first result or 'all' for every selected result.",
			},
			timeout_ms: {
				type: ["integer", "null"],
				description: "Wait for 1 to 120000 milliseconds. Use null for 30000 milliseconds.",
			},
		},
	),
	tool("stop_agent", "Stop a queued or running agent when you no longer need its result.", {
		id: { type: "string", description: "The ID that spawn_agent returned for this run." },
	}),
]
