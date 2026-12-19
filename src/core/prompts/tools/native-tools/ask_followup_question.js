export const MAX_FOLLOW_UP_SUGGESTIONS = 4;
const ASK_FOLLOWUP_QUESTION_DESCRIPTION = `Ask the user one question or a multi-step wizard (via \`questions\`) when missing details block progress. Provide 2-4 actionable suggestions in \`follow_up\` without placeholders.`;
const QUESTION_PARAMETER_DESCRIPTION = `Clear, specific question capturing the missing information`;
const FOLLOW_UP_PARAMETER_DESCRIPTION = `2-4 actionable suggested responses; may include a mode switch`;
const FOLLOW_UP_TEXT_DESCRIPTION = `Suggested answer the user can pick`;
const FOLLOW_UP_MODE_DESCRIPTION = `Optional mode slug if chosen (e.g. code, architect)`;
const MULTI_SELECT_DESCRIPTION = `True to allow multiple selections; false or null for single choice`;
const QUESTIONS_PARAMETER_DESCRIPTION = `Optional array of 2+ wizard steps; null for a single question`;
const suggestionItemSchema = {
    type: "object",
    properties: {
        text: {
            type: "string",
            description: FOLLOW_UP_TEXT_DESCRIPTION,
        },
        mode: {
            type: ["string", "null"],
            description: FOLLOW_UP_MODE_DESCRIPTION,
        },
    },
    required: ["text", "mode"],
    additionalProperties: false,
};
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
};
//# sourceMappingURL=ask_followup_question.js.map