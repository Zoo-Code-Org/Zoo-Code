import type OpenAI from "openai"
import { McpHub } from "../../../../services/mcp/McpHub"
import { computeMcpToolName, recordMcpToolName } from "../../../../utils/mcp-name"
import { normalizeToolSchema, type JsonSchema } from "../../../../utils/json-schema"

/**
 * Dynamically generates native tool definitions for all enabled tools across connected MCP servers.
 * Tools are deduplicated by name to prevent API errors. When the same server exists in both
 * global and project configs, project servers take priority (handled by McpHub.getServers()).
 *
 * @param mcpHub The McpHub instance containing connected servers.
 * @returns An array of OpenAI.Chat.ChatCompletionTool definitions.
 */
export function getMcpServerTools(mcpHub?: McpHub, allowedServers?: string[]): OpenAI.Chat.ChatCompletionTool[] {
	if (!mcpHub) {
		return []
	}

	let servers = mcpHub.getServers()

	// Filter servers by allowlist if provided
	if (allowedServers) {
		const allowSet = new Set(allowedServers)
		servers = servers.filter((s) => allowSet.has(s.name))
	}
	const tools: OpenAI.Chat.ChatCompletionTool[] = []
	// Track seen tool names to prevent duplicates (e.g., when same server exists in both global and project configs)
	const seenToolNames = new Set<string>()

	for (const server of servers) {
		if (!server.tools) {
			continue
		}
		for (const tool of server.tools) {
			// Filter tools where tool.enabledForPrompt is not explicitly false
			if (tool.enabledForPrompt === false) {
				continue
			}

			// Compute the sanitized tool name for API compliance first. The
			// build records the ledger pair only after the duplicate skip, so
			// a name this list never advertises (a duplicate readfile/read.file
			// pair, first occurrence wins) cannot make the advertised name
			// ambiguous for the model (CR thread 4747545453). The scope call is
			// required: a hub without it must fail loudly instead of silently
			// recording a pair no scope will ever release (CR thread
			// 4747545471). The records end when the hub's server list changes
			// and a replaced server's pair stops conflicting with its
			// replacement (CR thread 4727751392).
			const toolName = computeMcpToolName(server.name, tool.name)

			// Skip duplicate tool names - first occurrence wins (project servers come before global servers)
			if (seenToolNames.has(toolName)) {
				continue
			}
			seenToolNames.add(toolName)

			recordMcpToolName(toolName, server.name, tool.name, mcpHub.getToolAliasScopeId())

			const originalSchema = tool.inputSchema as Record<string, unknown> | undefined

			// Normalize schema for JSON Schema 2020-12 compliance (type arrays → anyOf)
			let parameters: JsonSchema
			if (originalSchema) {
				parameters = normalizeToolSchema(originalSchema) as JsonSchema
			} else {
				// No schema provided - create a minimal valid schema
				parameters = { type: "object", additionalProperties: false } as JsonSchema
			}

			const toolDefinition: OpenAI.Chat.ChatCompletionTool = {
				type: "function",
				function: {
					name: toolName,
					description: tool.description,
					parameters: parameters as OpenAI.FunctionParameters,
				},
			}

			tools.push(toolDefinition)
		}
	}

	return tools
}
