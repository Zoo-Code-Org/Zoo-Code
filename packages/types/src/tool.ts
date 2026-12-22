import { z } from "zod"

/**
 * ToolGroup
 */

export const toolGroups = ["read", "edit", "command", "mcp", "modes"] as const

export const toolGroupsSchema = z.enum(toolGroups)

/**
 * Tool groups that have been removed but may still exist in user config files.
 * Used by schema preprocessing to silently strip these before validation,
 * preventing errors for users with older configs.
 */
export const deprecatedToolGroups: readonly string[] = ["browser"]

export type ToolGroup = z.infer<typeof toolGroupsSchema>

/**
 * ToolName
 */

export const toolNames = [
	"execute_command",
	"read_file",
	"read_command_output",
	"write_to_file",
	"apply_diff",
	"edit",
	"search_and_replace",
	"search_replace",
	"edit_file",
	"apply_patch",
	"search_files",
	"list_files",
	"use_mcp_tool",
	"access_mcp_resource",
	"mcp_load",
	"load_tools",
	"ask_followup_question",
	"attempt_completion",
	"switch_mode",
	"new_task",
	"run_subagents",
	"message_subagent",
	"manage_subagent_worktree",
	"fetch_url",
	"web_search",
	"get_diagnostics",
	"code_navigation",
	"present_plan",
	"render_widget",
	"memory_save",
	"start_background_command",
	"read_background_output",
	"stop_background_command",
	"codebase_search",
	"update_todo_list",
	"run_slash_command",
	"skill",
	"generate_image",
	"browser_action",
	"schedule",
	"debug_session",
	// Kept so saved disabledTools and usage stats that name it still parse.
	"custom_tool",
	"invalid_tool_call",
] as const

export const toolNamesSchema = z.enum(toolNames)

export type ToolName = z.infer<typeof toolNamesSchema>

/**
 * ToolUsage
 */

export const toolUsageSchema = z.partialRecord(
	toolNamesSchema,
	z.object({
		attempts: z.number(),
		failures: z.number(),
	}),
)

export type ToolUsage = z.infer<typeof toolUsageSchema>
