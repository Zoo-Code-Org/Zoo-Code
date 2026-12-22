import type { Anthropic } from "@anthropic-ai/sdk"

import type { ClineAsk, ToolProgressStatus, ToolGroup, ToolName, GenerateImageParams } from "@roo-code/types"

import type { DcgDecision } from "../services/destructive-command-guard/runner"

export type ToolResponse = string | Array<Anthropic.TextBlockParam | Anthropic.ImageBlockParam>

/**
 * A file a tool action will touch, as the filesystem sees it.
 *
 * The `path` in a tool's ask message is formatted for the chat and can lose
 * information: on POSIX, `getReadablePath` rewrites a literal backslash in a
 * filename into a directory separator. Permission checks must therefore use the
 * same resolved path the tool hands to the filesystem, never the display path.
 */
export type ApprovalFileTarget = {
	/** Absolute path in the platform's native spelling, exactly as the tool accesses it. */
	absolutePath: string
	isOutsideWorkspace: boolean
}

/**
 * Extra inputs that only some ask types consult when resolving auto-approval.
 * Carried from the tool through `askApproval` into `Task.ask` and onward to
 * `checkAutoApproval`. All fields are optional, so tools that pass nothing
 * keep the existing behavior.
 */
export type AutoApprovalContext = {
	/**
	 * Verdict of a Destructive Command Guard run the tool already performed
	 * for this exact command (`execute_command` only). Infra failures never
	 * produce a verdict — they surface as a retryable tool error beforehand.
	 */
	dcgDecision?: DcgDecision
	/**
	 * The directory that the command actually runs in (`execute_command` only).
	 * Command lists judge this directory, so a command in another workspace folder
	 * follows that folder's policy, not the task folder's.
	 */
	commandCwd?: string
	/**
	 * Every file the tool action will access, one entry per file named in the
	 * ask message (`tool` asks only). When present, auto-approval decides on
	 * these targets instead of the message's display paths, and asks the user
	 * if they are invalid or do not cover every named file.
	 */
	fileTargets?: readonly ApprovalFileTarget[]
}

export type AskApproval = (
	type: ClineAsk,
	partialMessage?: string,
	progressStatus?: ToolProgressStatus,
	forceApproval?: boolean,
	autoApprovalContext?: AutoApprovalContext,
) => Promise<boolean>

export type HandleError = (action: string, error: Error) => Promise<void>

export type PushToolResult = (content: ToolResponse) => void

export interface TextContent {
	type: "text"
	content: string
	partial: boolean
}

export const toolParamNames = [
	"command",
	"path",
	"content",
	"regex",
	"file_pattern",
	"recursive",
	"action",
	"url",
	"coordinate",
	"text",
	"server_name",
	"tool_name",
	"arguments",
	"uri",
	"question",
	"result",
	"diff",
	"mode_slug",
	"reason",
	"line",
	"mode",
	"message",
	"cwd",
	"follow_up",
	"task",
	"size",
	"query",
	"args",
	"skill", // skill tool parameter
	"start_line",
	"end_line",
	"todos",
	"prompt",
	"image",
	// read_file parameters (native protocol)
	"operations", // search_and_replace parameter for multiple operations
	"patch", // apply_patch parameter
	"file_path", // search_replace and edit_file parameter
	"old_string", // search_replace and edit_file parameter
	"new_string", // search_replace and edit_file parameter
	"replace_all", // edit tool parameter for replacing all occurrences
	"expected_replacements", // edit_file parameter for multiple occurrences
	"timeout", // execute_command parameter
	"artifact_id", // read_command_output parameter
	"search", // read_command_output parameter for grep-like search
	"offset", // read_command_output and read_file parameter
	"limit", // read_command_output and read_file parameter
	// read_file indentation mode parameters
	"indentation",
	"anchor_line",
	"max_levels",
	"include_siblings",
	"include_header",
	"max_lines",
	// read_file legacy format parameter (backward compatibility)
	"files",
	"line_ranges",
	"subagent_id",
	"title",
	"plan",
	"process_id",
	"max_chars",
	"raw",
	"max_results",
	"severity",
	"character",
	"target_mode",
	"category",
	"max_turns",
	"tasks",
	"html",
	"height",
	"action",
	"delay_seconds",
	"cron_expression",
	"max_iterations",
	"schedule_id",
	"names",
	"condition",
	"expression",
	"thread_id",
	"frame_id",
	"configuration",
] as const

export type ToolParamName = (typeof toolParamNames)[number]

/**
 * Type map defining the native (typed) argument structure for each tool.
 * Tools not listed here will fall back to `any` for backward compatibility.
 */
export type NativeToolArgs = {
	access_mcp_resource: { server_name: string; uri: string }
	read_file: import("@roo-code/types").ReadFileToolParams
	read_command_output: { artifact_id: string; search?: string; offset?: number; limit?: number }
	attempt_completion: { result: string }
	execute_command: { command: string; cwd?: string; timeout?: number | null }
	apply_diff: { path: string; diff: string }
	edit: { file_path: string; old_string: string; new_string: string; replace_all?: boolean }
	search_and_replace: { file_path: string; old_string: string; new_string: string; replace_all?: boolean }
	search_replace: { file_path: string; old_string: string; new_string: string }
	edit_file: { file_path: string; old_string: string; new_string: string; expected_replacements?: number }
	apply_patch: { patch: string }
	list_files: { path: string; recursive?: boolean }
	new_task: { mode: string; message: string; todos?: string }
	ask_followup_question: {
		question: string
		follow_up: Array<{ text: string; mode?: string | null }>
		multi_select?: boolean | null
		questions?: Array<{
			question: string
			multi_select?: boolean | null
			follow_up: Array<{ text: string; mode?: string | null }>
		}> | null
	}
	codebase_search: { query: string; path?: string }
	generate_image: GenerateImageParams
	browser_action: {
		action:
			| "launch"
			| "click"
			| "hover"
			| "type"
			| "fill"
			| "press_key"
			| "wait"
			| "scroll_down"
			| "scroll_up"
			| "close"
		url?: string | null
		coordinate?: string | null
		text?: string | null
	}
	run_slash_command: { command: string; args?: string }
	skill: { skill: string; args?: string }
	run_subagents: {
		tasks: Array<{
			role: string
			prompt: string
			mode?: string | null
			access?: "read_only" | "write" | null
			workspace?: "worktree" | "inherit" | null
		}>
		max_turns?: number | null
	}
	message_subagent: {
		subagent_id: string
		message: string
		max_turns?: number | null
	}
	manage_subagent_worktree: {
		subagent_id: string
		action: "merge" | "discard"
	}
	fetch_url: {
		url: string
		max_chars?: number | null
		raw?: boolean | null
	}
	web_search: {
		query: string
		max_results?: number | null
	}
	get_diagnostics: {
		path?: string | null
		severity?: "error" | "warning" | "info" | "hint" | null
	}
	code_navigation: {
		action: "definition" | "references" | "symbols" | "hover" | "incoming_calls" | "outgoing_calls"
		path?: string | null
		line?: number | null
		character?: number | null
		query?: string | null
	}
	present_plan: {
		title: string
		plan: string
		target_mode?: string | null
	}
	render_widget: {
		title: string
		html: string
		height?: number | null
	}
	memory_save: {
		action: "save" | "delete" | "list"
		category?: "project_fact" | "architecture" | "convention" | "user_preference" | "command" | null
		content?: string | null
	}
	start_background_command: {
		command: string
		cwd?: string | null
	}
	read_background_output: {
		process_id: string
		offset?: number | null
	}
	stop_background_command: {
		process_id: string
	}
	schedule: {
		action: "create" | "list" | "cancel"
		prompt?: string | null
		delay_seconds?: number | null
		cron_expression?: string | null
		max_iterations?: number | null
		schedule_id?: string | null
	}
	debug_session: {
		action:
			| "status"
			| "stack_trace"
			| "variables"
			| "evaluate"
			| "add_breakpoint"
			| "remove_breakpoint"
			| "clear_breakpoints"
			| "start"
			| "stop"
		path?: string | null
		line?: number | null
		condition?: string | null
		expression?: string | null
		thread_id?: number | null
		frame_id?: number | null
		configuration?: string | null
	}
	search_files: { path: string; regex: string; file_pattern?: string | null }
	switch_mode: { mode_slug: string; reason: string }
	update_todo_list: { todos: string }
	use_mcp_tool: { server_name: string; tool_name: string; arguments?: Record<string, unknown> }
	mcp_load: { query: string }
	load_tools: { names?: string[] | null; query?: string | null }
	write_to_file: { path: string; content: string }
	// Add more tools as they are migrated to native protocol
}

/**
 * Generic ToolUse interface that provides proper typing for both protocols.
 *
 * @template TName - The specific tool name, which determines the nativeArgs type
 */
export interface ToolUse<TName extends ToolName = ToolName> {
	type: "tool_use"
	id?: string // Optional ID to track tool calls
	name: TName
	/**
	 * The original tool name as called by the model (e.g. an alias like "edit_file"),
	 * if it differs from the canonical tool name used for execution.
	 * Used to preserve tool names in API conversation history.
	 */
	originalName?: string
	// params is a partial record, allowing only some or none of the possible parameters to be used
	params: Partial<Record<ToolParamName, string>>
	partial: boolean
	// nativeArgs is properly typed based on TName if it's in NativeToolArgs, otherwise never
	nativeArgs?: TName extends keyof NativeToolArgs ? NativeToolArgs[TName] : never
	/**
	 * Flag indicating whether the tool call used a legacy/deprecated format.
	 * Used for telemetry tracking to monitor migration from old formats.
	 */
	usedLegacyFormat?: boolean
}

/**
 * Represents a native MCP tool call from the model.
 * In native mode, MCP tools are called directly with their prefixed name (e.g., "mcp_serverName_toolName")
 * rather than through the use_mcp_tool wrapper. This type preserves the original tool name
 * so it appears correctly in API conversation history.
 */
export interface McpToolUse {
	type: "mcp_tool_use"
	id?: string // Tool call ID from the API
	/** The original tool name from the API (e.g., "mcp_serverName_toolName") */
	name: string
	/** Extracted server name from the tool name */
	serverName: string
	/** Extracted tool name from the tool name */
	toolName: string
	/** Arguments passed to the MCP tool */
	arguments: Record<string, unknown>
	partial: boolean
}

// Define tool group configuration
export type ToolGroupConfig = {
	tools: readonly string[]
	alwaysAvailable?: boolean // Whether this group is always available and shouldn't show in prompts view
	customTools?: readonly string[] // Opt-in only tools - only available when explicitly included via model's includedTools
}

// Define available tool groups.
export const TOOL_GROUPS: Record<ToolGroup, ToolGroupConfig> = {
	read: {
		tools: [
			"read_file",
			"search_files",
			"list_files",
			"codebase_search",
			"get_diagnostics",
			"code_navigation",
			"fetch_url",
			"web_search",
		],
	},
	edit: {
		tools: ["apply_diff", "write_to_file", "generate_image"],
		customTools: ["edit", "search_replace", "edit_file", "apply_patch"],
	},
	command: {
		tools: [
			"execute_command",
			"read_command_output",
			"start_background_command",
			"read_background_output",
			"stop_background_command",
		],
	},
	mcp: {
		tools: ["use_mcp_tool", "access_mcp_resource", "mcp_load"],
	},
	modes: {
		tools: [
			"switch_mode",
			"new_task",
			"run_subagents",
			"message_subagent",
			"manage_subagent_worktree",
			"present_plan",
			"schedule",
			"debug_session",
		],
		alwaysAvailable: true,
	},
}

// Tools that are always available to all modes.
export const ALWAYS_AVAILABLE_TOOLS: ToolName[] = [
	"ask_followup_question",
	"attempt_completion",
	"switch_mode",
	"new_task",
	"run_subagents",
	"message_subagent",
	"manage_subagent_worktree",
	"present_plan",
	"render_widget",
	"memory_save",
	"update_todo_list",
	"run_slash_command",
	"skill",
	"browser_action",
	"schedule",
	"debug_session",
	"load_tools",
] as const

export interface DeferredBuiltinToolEntry {
	name: ToolName
	summary: string
	keywords: string[]
}

/**
 * Specialized built-in tools deferred behind `load_tools` until requested or
 * referenced in task history (except when a model explicitly includes them
 * via `modelInfo.includedTools`). Tools needed for common delegation paths stay
 * eager to avoid an extra model turn.
 */
export const DEFERRED_BUILTIN_TOOL_CATALOG: readonly DeferredBuiltinToolEntry[] = [
	{
		name: "render_widget",
		summary: "Render an interactive inline HTML/CSS/SVG chart, diagram, or UI widget in chat.",
		keywords: ["widget", "render", "html", "svg", "chart", "diagram", "visual", "ui", "table"],
	},
	{
		name: "fetch_url",
		summary: "Fetch a public URL and return readable text or JSON.",
		keywords: ["fetch", "url", "http", "https", "webpage", "page", "read online"],
	},
	{
		name: "web_search",
		summary: "Search the web for current public information.",
		keywords: ["web", "search", "internet", "online", "lookup", "news"],
	},
	{
		name: "schedule",
		summary: "Create, list, or cancel one-shot timers or recurring cron schedules.",
		keywords: ["schedule", "cron", "timer", "delay", "recurring", "automation"],
	},
	{
		name: "debug_session",
		summary:
			"Inspect active DAP debug sessions, stack traces, local variables, breakpoints, evaluate expressions, or start/stop launch configurations.",
		keywords: [
			"debug",
			"debugger",
			"dap",
			"breakpoint",
			"breakpoints",
			"stack",
			"trace",
			"variables",
			"evaluate",
			"launch",
		],
	},
	{
		name: "memory_save",
		summary: "Save, list, or delete durable project-level workspace notes across sessions.",
		keywords: ["memory", "remember", "note", "notes", "persist", "convention"],
	},
	{
		name: "skill",
		summary: "Load specialized skill instructions on demand by skill name.",
		keywords: ["skill", "skills", "playbook", "instructions", "workflow"],
	},
	{
		name: "edit",
		summary: "Edit an existing file by replacing an exact old_string with new_string; supports replace_all.",
		keywords: ["edit", "replace", "modify", "old_string", "new_string", "replace_all"],
	},
	{
		name: "edit_file",
		summary: "Edit a file with exact replacements and an optional expected replacement count.",
		keywords: ["edit_file", "replace", "expected_replacements", "modify"],
	},
	{
		name: "search_replace",
		summary: "Replace an exact search string in an existing file with new text.",
		keywords: ["search_replace", "replace", "search", "modify"],
	},
] as const

export const DEFERRED_BUILTIN_TOOLS = new Set<string>(DEFERRED_BUILTIN_TOOL_CATALOG.map((entry) => entry.name))

/**
 * Deferred tools that stay hidden from the initial tool list even when a model
 * profile explicitly includes them. Duplicate edit implementations belong
 * behind `load_tools` to keep the model's tool choice unambiguous.
 */
export const FORCE_DEFERRED_BUILTIN_TOOL_NAMES = new Set<string>(["edit", "edit_file", "search_replace"])

/**
 * Central registry of tool aliases.
 * Maps alias name -> canonical tool name.
 *
 * This allows models to use alternative names for tools (e.g., "edit_file" instead of "apply_diff").
 * When a model calls a tool by its alias, the system resolves it to the canonical name for execution,
 * but preserves the alias in API conversation history for consistency.
 *
 * To add a new alias, simply add an entry here. No other files need to be modified.
 */
export const TOOL_ALIASES: Record<string, ToolName> = {
	write_file: "write_to_file",
	search_and_replace: "edit",
} as const

export type DiffResult =
	| { success: true; content: string; failParts?: DiffResult[]; blockCount?: number }
	| ({
			success: false
			error?: string
			details?: {
				similarity?: number
				threshold?: number
				matchedRange?: { start: number; end: number }
				searchContent?: string
				bestMatch?: string
			}
			failParts?: DiffResult[]
	  } & ({ error: string } | { failParts: DiffResult[] }))

export interface DiffItem {
	content: string
	startLine?: number
}

export interface DiffStrategy {
	/**
	 * Get the name of this diff strategy for analytics and debugging
	 * @returns The name of the diff strategy
	 */
	getName(): string

	/**
	 * Apply a diff to the original content
	 * @param originalContent The original file content
	 * @param diffContent The diff content in the strategy's format (string for legacy, DiffItem[] for new)
	 * @param startLine Optional line number where the search block starts. If not provided, searches the entire file.
	 * @param endLine Optional line number where the search block ends. If not provided, searches the entire file.
	 * @returns A DiffResult object containing either the successful result or error details
	 */
	applyDiff(
		originalContent: string,
		diffContent: string | DiffItem[],
		startLine?: number,
		endLine?: number,
	): Promise<DiffResult>

	getProgressStatus?(toolUse: ToolUse, result?: DiffResult): ToolProgressStatus
}
