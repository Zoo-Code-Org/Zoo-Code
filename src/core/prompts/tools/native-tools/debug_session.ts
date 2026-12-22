import type OpenAI from "openai"

const DEBUG_SESSION_DESCRIPTION = `Inspect or control the IDE's native debugger (VS Code / Cursor / Antigravity / Windsurf DAP): view active debug session & breakpoints ('status'), inspect call stack ('stack_trace'), inspect local variables ('variables'), evaluate an expression ('evaluate'), manage breakpoints ('add_breakpoint', 'remove_breakpoint', 'clear_breakpoints'), or start/stop a launch.json debug configuration ('start', 'stop').`

export default {
	type: "function",
	function: {
		name: "debug_session",
		description: DEBUG_SESSION_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: [
						"status",
						"stack_trace",
						"variables",
						"evaluate",
						"add_breakpoint",
						"remove_breakpoint",
						"clear_breakpoints",
						"start",
						"stop",
					],
					description: "Debugger action to perform",
				},
				path: {
					type: ["string", "null"],
					description: "File path for add_breakpoint or remove_breakpoint, otherwise null",
				},
				line: {
					type: ["integer", "null"],
					description: "1-based line number for breakpoint operations, otherwise null",
				},
				condition: {
					type: ["string", "null"],
					description: "Optional breakpoint condition expression, or null",
				},
				expression: {
					type: ["string", "null"],
					description: "Expression to evaluate for action='evaluate', otherwise null",
				},
				thread_id: {
					type: ["integer", "null"],
					description: "Optional DAP thread ID (defaults to first active thread)",
				},
				frame_id: {
					type: ["integer", "null"],
					description: "Optional DAP stack frame ID (defaults to top frame)",
				},
				configuration: {
					type: ["string", "null"],
					description: "Optional launch.json configuration name for action='start', otherwise null",
				},
			},
			required: ["action", "path", "line", "condition", "expression", "thread_id", "frame_id", "configuration"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
