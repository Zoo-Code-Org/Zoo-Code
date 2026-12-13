import type OpenAI from "openai"

export const MAX_FOLLOW_UP_SUGGESTIONS = 4

const ASK_FOLLOWUP_QUESTION_DESCRIPTION = `Ask the user one or a short multi-step sequence of clarifying questions to gather additional information needed to complete the task.

Parameters:
- question: (required) Primary question text (or first question when asking multiple steps)
- follow_up: (required) List of 2-4 suggested answers for the primary question. Suggestions must be complete, actionable answers without placeholders. Optionally include mode to switch modes (code/architect/etc.)
- multi_select: (optional, null if omitted) Set to true when the user can pick multiple options at once for the primary question
- questions: (optional, null if asking a single question) Provide an array of 2+ steps [{ question, multi_select, follow_up }] when you need to ask multiple related clarifying questions in one interactive wizard instead of back-to-back tool calls

Example: Asking for file path
{ "question": "What is the path to the frontend-config.json file?", "follow_up": [{ "text": "./src/frontend-config.json", "mode": null }, { "text": "./config/frontend-config.json", "mode": null }, { "text": "./frontend-config.json", "mode": null }], "multi_select": null, "questions": null }

Example: Asking a 2-step wizard with single + multi-select
{ "question": "Which style direction do you prefer?", "follow_up": [{ "text": "Minimal monochrome", "mode": null }, { "text": "Warm editorial", "mode": null }], "multi_select": false, "questions": [{ "question": "Which style direction do you prefer?", "multi_select": false, "follow_up": [{ "text": "Minimal monochrome", "mode": null }, { "text": "Warm editorial", "mode": null }] }, { "question": "Which sections should be included?", "multi_select": true, "follow_up": [{ "text": "Pricing", "mode": null }, { "text": "Testimonials", "mode": null }, { "text": "FAQ", "mode": null }] }] }`

const QUESTION_PARAMETER_DESCRIPTION = `Clear, specific question that captures the missing information you need`

const FOLLOW_UP_PARAMETER_DESCRIPTION = `Required list of 2-4 suggested responses; each suggestion must be a complete, actionable answer and may include a mode switch`

const FOLLOW_UP_TEXT_DESCRIPTION = `Suggested answer the user can pick`

const FOLLOW_UP_MODE_DESCRIPTION = `Optional mode slug to switch to if this suggestion is chosen (e.g., code, architect)`

const MULTI_SELECT_DESCRIPTION = `Set to true to allow selecting multiple options with checkboxes; false or null for single choice`

const QUESTIONS_PARAMETER_DESCRIPTION = `Optional array of 2+ step objects for a multi-step follow-up wizard; null for a single question`

const suggestionItemSchema = {
	type: "object" as const,
	properties: {
		text: {
			type: "string" as const,
			description: FOLLOW_UP_TEXT_DESCRIPTION,
		},
		mode: {
			type: ["string", "null"] as ["string", "null"],
			description: FOLLOW_UP_MODE_DESCRIPTION,
		},
	},
	required: ["text", "mode"],
	additionalProperties: false,
}

export default {
	type: "function",
	function: {
		name: "ask_followup_question",
		description: ASK_FOLLOWUP_QUESTION_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				question: {
					type: "string",
					description: QUESTION_PARAMETER_DESCRIPTION,
				},
				follow_up: {
					type: "array",
					description: FOLLOW_UP_PARAMETER_DESCRIPTION,
					items: suggestionItemSchema,
					minItems: 1,
				},
				multi_select: {
					type: ["boolean", "null"],
					description: MULTI_SELECT_DESCRIPTION,
				},
				questions: {
					type: ["array", "null"],
					description: QUESTIONS_PARAMETER_DESCRIPTION,
					items: {
						type: "object",
						properties: {
							question: {
								type: "string",
								description: QUESTION_PARAMETER_DESCRIPTION,
							},
							multi_select: {
								type: ["boolean", "null"],
								description: MULTI_SELECT_DESCRIPTION,
							},
							follow_up: {
								type: "array",
								description: FOLLOW_UP_PARAMETER_DESCRIPTION,
								items: suggestionItemSchema,
								minItems: 1,
							},
						},
						required: ["question", "multi_select", "follow_up"],
						additionalProperties: false,
					},
				},
			},
			required: ["question", "follow_up", "multi_select", "questions"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
