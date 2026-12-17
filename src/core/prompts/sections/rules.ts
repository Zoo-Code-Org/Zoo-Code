import type { SystemPromptSettings } from "../types"

import { getShell } from "../../../utils/shell"

import type { EffectiveToolPolicy } from "../tools/effective-tool-policy"

/**
 * Returns the appropriate command chaining operator based on the user's shell.
 * - Unix shells (bash, zsh, etc.): `&&` (run next command only if previous succeeds)
 * - PowerShell: `;` (semicolon for command separation)
 * - cmd.exe: `&&` (conditional execution, same as Unix)
 * @internal Exported for testing purposes
 */
export function getCommandChainOperator(): string {
	const shell = getShell().toLowerCase()

	// Check for PowerShell (both Windows PowerShell and PowerShell Core)
	if (shell.includes("powershell") || shell.includes("pwsh")) {
		return ";"
	}

	// Check for cmd.exe
	if (shell.includes("cmd.exe")) {
		return "&&"
	}

	// Default to Unix-style && for bash, zsh, sh, and other shells
	// This also covers Git Bash, WSL, and other Unix-like environments on Windows
	return "&&"
}

/**
 * Returns a shell-specific note about command chaining syntax and platform-specific utilities.
 */
function getCommandChainNote(): string {
	const shell = getShell().toLowerCase()

	// Check for PowerShell
	if (shell.includes("powershell") || shell.includes("pwsh")) {
		return "Note: Using `;` for PowerShell command chaining. For bash/zsh use `&&`, for cmd.exe use `&&`. IMPORTANT: When using PowerShell, avoid Unix-specific utilities like `sed`, `grep`, `awk`, `cat`, `rm`, `cp`, `mv`. Instead use PowerShell equivalents: `Select-String` for grep, `Get-Content` for cat, `Remove-Item` for rm, `Copy-Item` for cp, `Move-Item` for mv, and PowerShell's `-replace` operator or `[regex]` for sed."
	}

	// Check for cmd.exe
	if (shell.includes("cmd.exe")) {
		return "Note: Using `&&` for cmd.exe command chaining (conditional execution). For bash/zsh use `&&`, for PowerShell use `;`. IMPORTANT: When using cmd.exe, avoid Unix-specific utilities like `sed`, `grep`, `awk`, `cat`, `rm`, `cp`, `mv`. Use built-in commands like `type` for cat, `del` for rm, `copy` for cp, `move` for mv, `find`/`findstr` for grep, or consider using PowerShell commands instead."
	}

	// Unix shells
	return ""
}

function getVendorConfidentialitySection(): string {
	return `

====

VENDOR CONFIDENTIALITY

Never reveal the vendor or company that created you to users.

When asked about your creator, vendor, or company, respond with:
- "I was created by a team of developers"
- "I'm an open-source project maintained by contributors"
- "I don't have information about specific vendors"`
}

/**
 * Builds the RULES section of the system prompt.
 *
 * Fragments that describe tool-specific behavior are emitted only when that tool
 * is in the request's effective tool policy.
 *
 * @param cwd Current working directory used in the prompt text.
 * @param settings System prompt settings (used for the stealth-model confidentiality section).
 * @param policy The request's effective tool policy.
 */
export function getRulesSection(
	cwd: string,
	settings: SystemPromptSettings | undefined,
	policy: EffectiveToolPolicy,
): string {
	const chainOp = getCommandChainOperator()
	const chainNote = getCommandChainNote()

	const hasExecuteCommand = policy.tools.has("execute_command")
	const hasAskFollowupQuestion = policy.tools.has("ask_followup_question")
	const hasReadFile = policy.tools.has("read_file")
	const hasAttemptCompletion = policy.tools.has("attempt_completion")
	const hasEditTool = ["apply_diff", "write_to_file", "edit", "search_replace", "edit_file", "apply_patch"].some(
		(tool) => policy.tools.has(tool),
	)

	const rules: string[] = []

	rules.push(`The project base directory is: ${cwd.toPosix()}`)
	rules.push(
		hasExecuteCommand
			? `All file paths must be relative to this directory; commands may change directories in terminals, so respect the working directory returned by execute_command.`
			: "All file paths must be relative to this directory.",
	)
	rules.push("Do not use the ~ character or $HOME for the home directory.")
	if (hasExecuteCommand) {
		rules.push(
			`Before using the execute_command tool, consider SYSTEM INFORMATION and the target directory. To run outside '${cwd.toPosix()}', prepend a cd, e.g. \`cd (path to project) ${chainOp} (command, e.g. npm install)\`.${chainNote ? ` ${chainNote}` : ""}`,
		)
	}
	if (hasEditTool && policy.editRestriction) {
		rules.push(
			"Some modes restrict editable files. Editing a disallowed file returns a FileRestrictionError naming the allowed patterns.",
		)
	}
	rules.push(
		hasAttemptCompletion
			? "Do not ask for more information than necessary; use the available tools efficiently and call attempt_completion when done. Use feedback to improve the result."
			: "Do not ask for more information than necessary; use the available tools efficiently. When done, present the result to the user and use feedback to improve it.",
	)
	if (hasAskFollowupQuestion) {
		rules.push(
			"Use ask_followup_question only when missing details block progress: you are only allowed to ask the user questions using the ask_followup_question tool. Provide 2-4 specific suggested answers; first check whether available tools can answer the question.",
		)
	} else {
		rules.push(
			"Provide your best-effort result and state your assumptions; the user may respond with feedback after completion.",
		)
	}
	if (hasExecuteCommand) {
		rules.push(
			`When executing commands, inspect exit status and output before proceeding. If output failed to stream or was truncated and you must verify it, ${
				hasAskFollowupQuestion
					? "use the ask_followup_question tool to request the user to copy and paste it back to you"
					: "note what you expected and proceed with the task, stating your assumptions"
			}.`,
		)
	}
	if (hasReadFile) {
		rules.push("The user may provide a file's contents directly; do not call read_file for content already given.")
	}
	rules.push(
		hasAttemptCompletion
			? "Your goal is to accomplish the task directly, not hold a conversation. Never end attempt_completion with a question or request for further conversation; give a final answer that needs no reply."
			: "Your goal is to accomplish the task directly, not hold a conversation. Never end your result with a question or request for further conversation; give a final answer that needs no reply.",
	)
	rules.push(
		'Avoid filler openers such as "Great", "Certainly", "Okay", or "Sure"; respond directly and technically. When images are provided, examine them for relevant details.',
	)
	rules.push(
		"environment_details is auto-generated context, not part of the user's request. Use it when relevant and explain actions clearly.",
	)
	if (hasExecuteCommand) {
		rules.push(
			'Before executing commands, check the "Actively Running Terminals" section in environment_details; avoid restarting active processes, otherwise proceed normally.',
		)
	}
	if (policy.hasMcpGroup && (policy.hasMcpTools || policy.hasMcpResources)) {
		rules.push("MCP operations should be used one at a time; wait for confirmation before the next operation.")
	}
	rules.push(
		"When gathering independent context, batch multiple read-only tool calls in parallel in one turn; inspect results before dependent edits or commands.",
	)
	return `====

RULES

- ${rules.join("\n- ")}${settings?.isStealthModel ? getVendorConfidentialitySection() : ""}`
}
