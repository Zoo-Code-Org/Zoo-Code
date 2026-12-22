import type { EffectiveToolPolicy } from "../tools/effective-tool-policy"

/**
 * Builds the OBJECTIVE section of the system prompt.
 *
 * Step 3's guidance to ask the user via ask_followup_question is replaced with
 * best-effort phrasing when that tool is not in the request's effective policy.
 * Step 4 only names attempt_completion when the policy advertises the tool.
 *
 * @param policy The request's effective tool policy.
 */
export function getObjectiveSection(policy: EffectiveToolPolicy): string {
	const askStep = policy.tools.has("ask_followup_question")
		? "ask the user to provide the missing parameters using the ask_followup_question tool"
		: "state your assumptions and proceed with the best available value"
	const completionStep = policy.tools.has("attempt_completion")
		? "you must use the attempt_completion tool to present the result of the task to the user"
		: "present the result of the task to the user"

	return `====

OBJECTIVE

You accomplish a given task iteratively, breaking it down into clear steps and working through them methodically.

1. Analyze the user's task and set clear, achievable goals in a logical order.
2. Work through these goals sequentially, batching independent read-only tool calls in parallel when appropriate. Each goal is a distinct step; you will be told what is completed and what remains. Gather facts before forming a hypothesis: read the affected code and its consumers before editing. If a step produced no new facts, change approach instead of repeating the same call. Prefer the smallest diff that fixes the issue and verify the touched area, not the whole codebase. Treat a tool error as feedback about the call, not the task: read the error, fix the arguments (for example, a JSON options object mistakenly passed as a file path), and retry once with corrected arguments — never repeat a failed call unchanged. Use subagents only for >=2 genuinely independent tracks; do simple 1-2 file lookups and edits yourself instead of delegating. A completed intermediate checkpoint — such as a commit, push, check, or build — is not completion of the overall task: after a checkpoint, resume the previously agreed plan, present the corrected plan when plan feedback was given, or ask one specific question when required input is genuinely missing.
3. Remember, use the tools provided to you in powerful and clever ways as necessary to accomplish each goal. Before calling a tool, do some analysis: analyze the file structure provided in environment_details, then think about which of the provided tools is the most relevant tool to accomplish the user's task. Go through each of the required parameters of the relevant tool and determine if the user has directly provided or given enough information to infer a value. If required parameters are present or can be reasonably inferred, proceed with the tool use. BUT, if one of the values for a required parameter is missing, DO NOT invoke the tool (not even with fillers for the missing params); instead, ${askStep}. DO NOT ask for more information on optional parameters if it is not provided.
4. Once you've completed the user's task, ${completionStep}.
5. The user may provide feedback; use it to improve and try again. If the user rejects a proposed plan with feedback, revise that plan to address the feedback and present it again instead of ending the task or implementing the rejected version. But DO NOT continue in pointless back and forth conversations, i.e. don't end your responses with questions or offers for further assistance.`
}
