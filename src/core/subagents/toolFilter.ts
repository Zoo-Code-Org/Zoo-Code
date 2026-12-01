import type OpenAI from "openai"

import { isForbiddenSubagentTool, type SubagentDefinition } from "@roo-code/types"

import { isMcpTool } from "../../utils/mcp-name"

/**
 * Tools a read-only subagent may keep even when its definition lists no
 * explicit tool set. Everything that can mutate the workspace, run commands or
 * start other work is excluded.
 */
export const SUBAGENT_READONLY_TOOLS = new Set([
	"read_file",
	"search_files",
	"list_files",
	"codebase_search",
	"read_command_output",
	"attempt_completion",
])

/**
 * The only tool that lets a headless run report a finished result. Without it
 * the run can never become `completed`, so it stays available even when the
 * definition's own lists omit it.
 */
export const SUBAGENT_COMPLETION_TOOL = "attempt_completion"

function toolName(tool: OpenAI.Chat.ChatCompletionTool): string | undefined {
	return "function" in tool ? tool.function?.name : undefined
}

/**
 * Whether the subagent definition allows this tool name.
 *
 * The order is deliberate: the flat-hierarchy ban wins over everything, then
 * the completion tool stays available, then the definition's own deny list,
 * its allow list, and finally the read-only class restriction. A definition can
 * therefore never re-enable a forbidden tool or remove the only way to finish.
 */
export function isToolAllowedForSubagent(name: string, definition: SubagentDefinition): boolean {
	// A dynamic MCP declaration (`mcp--server--tool`) offers exactly the
	// capability of `use_mcp_tool`, so the definition's lists must be read under
	// that canonical name. Otherwise a deny list naming `use_mcp_tool` would not
	// cover the dynamic tools the model can call instead.
	const policyName = isMcpTool(name) ? "use_mcp_tool" : name

	if (isForbiddenSubagentTool(name)) {
		return false
	}

	if (name === SUBAGENT_COMPLETION_TOOL) {
		return true
	}

	if ((definition.disallowedTools ?? []).includes(policyName)) {
		return false
	}

	if (definition.tools && !definition.tools.includes(policyName)) {
		return false
	}

	if (definition.readonly === true && !SUBAGENT_READONLY_TOOLS.has(policyName)) {
		return false
	}

	return true
}

/**
 * Applies the subagent definition to a built tool array.
 */
export function filterToolsForSubagent(
	tools: OpenAI.Chat.ChatCompletionTool[],
	definition: SubagentDefinition,
): OpenAI.Chat.ChatCompletionTool[] {
	return tools.filter((tool) => {
		const name = toolName(tool)

		if (!name) {
			return true
		}

		return isToolAllowedForSubagent(name, definition)
	})
}

/**
 * Restricts the provider's callable-name list the same way the tool array is
 * restricted, for providers that see all definitions but may call only a
 * subset.
 */
export function filterAllowedFunctionNamesForSubagent(
	names: string[] | undefined,
	definition: SubagentDefinition,
): string[] | undefined {
	if (!names) {
		return undefined
	}

	return names.filter((name) => isToolAllowedForSubagent(name, definition))
}
