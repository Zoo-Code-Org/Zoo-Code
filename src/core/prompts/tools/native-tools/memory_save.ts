import type OpenAI from "openai"

const MEMORY_SAVE_DESCRIPTION = `Persist, list, or delete durable project-level notes in Zoo Code's workspace memory across sessions (build/test commands, architecture facts, conventions, or explicit user preferences).
Never store secrets, passwords, or API tokens (any detected secrets are automatically redacted).`

export default {
	type: "function",
	function: {
		name: "memory_save",
		description: MEMORY_SAVE_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				action: {
					type: "string",
					enum: ["save", "delete", "list"],
					description: "Action to perform on persistent project memory",
				},
				category: {
					type: ["string", "null"],
					enum: ["project_fact", "architecture", "convention", "user_preference", "command", null],
					description: "Category when action='save'; pass null for list/delete",
				},
				content: {
					type: ["string", "null"],
					description:
						"Concise note to remember (for save, max 500 chars) or entry id (for delete); pass null for list",
				},
			},
			required: ["action", "category", "content"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
