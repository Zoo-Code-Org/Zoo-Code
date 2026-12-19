import type OpenAI from "openai"

const ATTEMPT_COMPLETION_DESCRIPTION = `Present the final result to the user after all required work and verification. Put the complete answer in result; do not repeat it in a separate assistant message and do not end with questions or offers of further help. Use only after previous tool uses have succeeded and the overall task is actually complete. Do not use it for an intermediate checkpoint (commit, push, check, or build) while a previously agreed plan or next step remains; resume that plan, present the corrected plan, or ask one specific question instead.`

const RESULT_PARAMETER_DESCRIPTION = `Final result message to deliver to the user once the task is complete`

export default {
	type: "function",
	function: {
		name: "attempt_completion",
		description: ATTEMPT_COMPLETION_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				result: {
					type: "string",
					description: RESULT_PARAMETER_DESCRIPTION,
				},
			},
			required: ["result"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
