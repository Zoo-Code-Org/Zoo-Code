import type OpenAI from "openai"

const LOAD_TOOLS_DESCRIPTION = `Load deferred built-in tools for this task (available from your next request): render_widget, schedule, memory_save, new_task, run_subagents, skill. Pass exact tool names or search keywords.`

export default {
	type: "function",
	function: {
		name: "load_tools",
		description: LOAD_TOOLS_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				names: {
					type: ["array", "null"],
					items: { type: "string" },
					description: "Exact built-in tool names to attach, or null when searching by query",
				},
				query: {
					type: ["string", "null"],
					description:
						"Keywords describing the needed capability (e.g. 'chart widget', 'cron schedule', 'subagent', 'memory', 'skill'), or null when passing names",
				},
			},
			required: ["names", "query"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
