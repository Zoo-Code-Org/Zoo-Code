import { Task } from "../task/Task"
import { formatResponse } from "../prompts/responses"
import { MAX_FOLLOW_UP_SUGGESTIONS } from "../prompts/tools/native-tools/ask_followup_question"
import type { ToolUse } from "../../shared/tools"
import { getSuggestionMode, type FollowUpStep, type SuggestionItem } from "@roo-code/types"

import { BaseTool, ToolCallbacks } from "./BaseTool"

interface Suggestion {
	text: string
	mode?: unknown
}

interface RawFollowupStep {
	question?: string
	multi_select?: boolean | null
	follow_up?: Suggestion[]
}

interface AskFollowupQuestionParams {
	question: string
	// follow_up is typed as an array, but at runtime the value may arrive as a
	// non-array (object/string/number) due to incremental JSON parsing, so the
	// runtime validation in execute() guards against that explicitly.
	follow_up: Suggestion[]
	multi_select?: boolean | null
	questions?: RawFollowupStep[] | null
}

function mapSuggestions(followUp: Suggestion[]): SuggestionItem[] {
	return followUp.slice(0, MAX_FOLLOW_UP_SUGGESTIONS).map((s) => ({
		answer: s.text,
		mode: getSuggestionMode(s.mode),
	}))
}

export class AskFollowupQuestionTool extends BaseTool<"ask_followup_question"> {
	readonly name = "ask_followup_question" as const

	async execute(params: AskFollowupQuestionParams, task: Task, callbacks: ToolCallbacks): Promise<void> {
		const { question, follow_up, multi_select, questions } = params
		const { handleError, pushToolResult } = callbacks

		const recordMissingParamError = async (paramName: string): Promise<void> => {
			task.consecutiveMistakeCount++
			task.recordToolError("ask_followup_question")
			task.didToolFailInCurrentTurn = true
			pushToolResult(await task.sayAndCreateMissingParamError("ask_followup_question", paramName))
		}

		const recordValidationError = async (message: string): Promise<void> => {
			task.consecutiveMistakeCount++
			task.recordToolError("ask_followup_question")
			task.didToolFailInCurrentTurn = true
			await task.say("error", message)
			pushToolResult(formatResponse.toolError(message))
		}

		try {
			const validQuestions: FollowUpStep[] = Array.isArray(questions)
				? questions
						.filter(
							(step): step is RawFollowupStep & { question: string; follow_up: Suggestion[] } =>
								Boolean(step) &&
								typeof step.question === "string" &&
								step.question.trim().length > 0 &&
								Array.isArray(step.follow_up),
						)
						.map((step) => ({
							question: step.question,
							suggest: mapSuggestions(step.follow_up),
							...(step.multi_select === true ? { multiSelect: true } : {}),
						}))
				: []

			if (!question && validQuestions.length === 0) {
				await recordMissingParamError("question")
				return
			}

			// Truly missing follow_up (null/undefined) -> report as a missing parameter unless steps cover it.
			if ((follow_up === undefined || follow_up === null) && validQuestions.length === 0) {
				await recordMissingParamError("follow_up")
				return
			}

			// Present-but-wrong-type follow_up (object/string/number) -> report a clear
			// type/shape error rather than the misleading "Missing value" message, so the
			// model can correct it instead of looping with the same payload.
			if (follow_up !== undefined && follow_up !== null && !Array.isArray(follow_up)) {
				await recordValidationError(
					"The 'follow_up' parameter must be an array of suggestion objects, each shaped like { text: string, mode?: string }. " +
						"Retry with 'follow_up' as a JSON array.",
				)
				return
			}

			const effectiveQuestion = question || validQuestions[0]?.question || ""
			const effectiveSuggest = Array.isArray(follow_up)
				? mapSuggestions(follow_up)
				: (validQuestions[0]?.suggest ?? [])
			const effectiveMultiSelect =
				multi_select === true || (validQuestions.length === 1 && validQuestions[0]?.multiSelect === true)

			// Transform follow_up suggestions to the format expected by task.ask
			const follow_up_json = {
				question: effectiveQuestion,
				suggest: effectiveSuggest,
				...(effectiveMultiSelect ? { multiSelect: true } : {}),
				...(validQuestions.length > 1 ? { questions: validQuestions } : {}),
			}

			task.consecutiveMistakeCount = 0
			const { text, images, segments } = await task.ask("followup", JSON.stringify(follow_up_json), false)
			const safeText = text ?? ""
			await task.say("user_feedback", safeText, images)
			// Only user segments expand. The tool result repeats the text by design.
			task.userMessageContent.push(...(await task.userInputContent(safeText, segments)))
			pushToolResult(formatResponse.toolResult(`<user_message>\n${safeText}\n</user_message>`, images))
		} catch (error) {
			await handleError("asking question", error as Error)
		}
	}

	override async handlePartial(task: Task, block: ToolUse<"ask_followup_question">): Promise<void> {
		const question: string | undefined = block.nativeArgs?.question ?? block.params.question

		// During partial streaming, only show the question to avoid displaying raw JSON
		// The full JSON with suggestions will be sent when the tool call is complete (!block.partial)
		await task.ask("followup", question ?? "", block.partial).catch(() => {})
	}
}

export const askFollowupQuestionTool = new AskFollowupQuestionTool()
