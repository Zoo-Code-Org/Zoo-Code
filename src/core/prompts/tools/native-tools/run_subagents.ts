import type OpenAI from "openai"

export const MAX_PARALLEL_SUBAGENTS = 5
export const DEFAULT_SUBAGENT_MAX_TURNS = 12
export const MAX_SUBAGENT_TURNS = 25

const RUN_SUBAGENTS_DESCRIPTION = `Launch 1 to ${MAX_PARALLEL_SUBAGENTS} focused subagents in parallel and wait for their results. Use only when work splits into >=2 genuinely independent research/review tracks (default read_only) or isolated write tasks (with git worktree sandboxing when access="write"); handle straightforward 1-2 file lookups or edits directly instead of spawning subagents.

Safety and isolation:
- access="read_only" (default): subagents can only read/search code; edits and commands are blocked.
- access="write": subagents can edit files and run permitted commands inside an isolated git worktree (workspace="worktree" default in git repos) so parallel authors cannot overwrite each other.
- Subagents cannot spawn nested subagents, cannot bypass .rooignore/protected files/command rules, and abort immediately if the parent task stops.`

export default {
	type: "function",
	function: {
		name: "run_subagents",
		description: RUN_SUBAGENTS_DESCRIPTION,
		strict: true,
		parameters: {
			type: "object",
			properties: {
				tasks: {
					type: "array",
					description: `List of 1-${MAX_PARALLEL_SUBAGENTS} independent subagent assignments to run concurrently`,
					items: {
						type: "object",
						properties: {
							role: {
								type: "string",
								description: "Short 2-5 word role title (e.g. 'Auth Researcher', 'UI Bug Fixer')",
							},
							prompt: {
								type: "string",
								description:
									"Clear self-contained brief stating what to investigate or implement and what to report",
							},
							mode: {
								type: ["string", "null"],
								description:
									"Optional mode slug (e.g. 'ask', 'code', 'architect'); null uses read_only/code default",
							},
							access: {
								type: ["string", "null"],
								enum: ["read_only", "write", null],
								description:
									"Permission level: 'read_only' (default) for research/review, 'write' for edits/tests",
							},
							workspace: {
								type: ["string", "null"],
								enum: ["worktree", "inherit", null],
								description:
									"Workspace isolation for write subagents: 'worktree' (default in git) or 'inherit'",
							},
						},
						required: ["role", "prompt", "mode", "access", "workspace"],
						additionalProperties: false,
					},
					minItems: 1,
				},
				max_turns: {
					type: ["integer", "null"],
					description: `Optional max LLM/tool turns per subagent (1-${MAX_SUBAGENT_TURNS}, default ${DEFAULT_SUBAGENT_MAX_TURNS})`,
				},
			},
			required: ["tasks", "max_turns"],
			additionalProperties: false,
		},
	},
} satisfies OpenAI.Chat.ChatCompletionTool
