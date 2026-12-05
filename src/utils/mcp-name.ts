/**
 * Utilities for sanitizing MCP server and tool names to conform to
 * API function name requirements across all providers.
 */

import {
	isMcpToolNameAmbiguous,
	resolveMcpToolAlias,
	recordMcpToolAlias,
	resolveMcpToolEchoRecord,
	isMcpToolEchoAmbiguous,
} from "./mcp-name-ledger"

/**
 * Separator used between MCP prefix, server name, and tool name.
 * We use "--" (double hyphen) because:
 * 1. It's allowed by all providers (dashes are permitted in function names)
 * 2. It won't conflict with underscores in sanitized server/tool names
 * 3. It's unique enough to be a reliable delimiter for parsing
 */
export const MCP_TOOL_SEPARATOR = "--"

/**
 * Prefix for all MCP tool function names.
 */
export const MCP_TOOL_PREFIX = "mcp"

/**
 * Normalize a string for comparison by treating hyphens and underscores as equivalent.
 * This is used to match tool names when models convert hyphens to underscores.
 *
 * @param name - The name to normalize
 * @returns The normalized name with all hyphens converted to underscores
 */
export function normalizeForComparison(name: string): string {
	return name.replace(/-/g, "_")
}

/**
 * Normalize an MCP tool name by converting underscore separators back to hyphens.
 * This handles the case where models (especially Claude) convert hyphens to underscores
 * in tool names when using native tool calling.
 *
 * For example: "mcp__server__tool" -> "mcp--server--tool"
 *
 * This function uses fuzzy matching - it treats hyphens and underscores as equivalent
 * when normalizing the separator pattern.
 *
 * @param toolName - The tool name that may have underscore separators
 * @returns The normalized tool name with hyphen separators
 */
export function normalizeMcpToolName(toolName: string): string {
	// Normalize for comparison to detect MCP tools regardless of separator style
	const normalized = normalizeForComparison(toolName)

	// Only normalize if it looks like an MCP tool (starts with mcp__)
	if (normalized.startsWith("mcp__")) {
		// Find the pattern: mcp{sep}server{sep}tool where sep is -- or __
		// We need to convert the separators while preserving the rest

		// Prefer the canonical separator when present: a raw "--" can only be a
		// separator, while "__" may be part of a legal server or tool name
		const parts = toolName.includes(MCP_TOOL_SEPARATOR) ? toolName.split(MCP_TOOL_SEPARATOR) : toolName.split("__")

		if (parts.length >= 3 && parts[0].toLowerCase() === "mcp") {
			// Reconstruct with proper -- separators
			const serverName = parts[1]
			const toolNamePart = parts.slice(2).join("--") // Rejoin in case tool name had separator
			return `${MCP_TOOL_PREFIX}${MCP_TOOL_SEPARATOR}${serverName}${MCP_TOOL_SEPARATOR}${toolNamePart}`
		}
	}
	return toolName
}

/**
 * Check if a tool name is an MCP tool (starts with the MCP prefix and separator).
 * Uses fuzzy matching to handle both hyphen and underscore separators.
 *
 * @param toolName - The tool name to check
 * @returns true if the tool name starts with "mcp--" or "mcp__", false otherwise
 */
export function isMcpTool(toolName: string): boolean {
	const normalized = normalizeForComparison(toolName)
	return normalized.startsWith(`${MCP_TOOL_PREFIX}__`)
}

/**
 * Sanitize a name to be safe for use in API function names.
 * This removes special characters and ensures the name starts correctly.
 *
 * Note: Hyphens are preserved since they are valid in function names.
 * Models may convert hyphens to underscores, but we handle this with
 * fuzzy matching when parsing tool names.
 *
 * @param name - The original name (e.g., MCP server name or tool name)
 * @returns A sanitized name that conforms to API requirements
 */
export function sanitizeMcpName(name: string): string {
	if (!name) {
		return "_"
	}

	// Replace spaces with underscores first
	let sanitized = name.replace(/\s+/g, "_")

	// Only allow alphanumeric, underscores, and hyphens
	sanitized = sanitized.replace(/[^a-zA-Z0-9_-]/g, "")

	// Replace any double-hyphen sequences with single hyphen to avoid separator conflicts
	sanitized = sanitized.replace(/--+/g, "-")

	// Ensure the name starts with a letter or underscore
	if (sanitized.length > 0 && !/^[a-zA-Z_]/.test(sanitized)) {
		sanitized = "_" + sanitized
	}

	// If empty after sanitization, use a placeholder
	if (!sanitized) {
		sanitized = "_unnamed"
	}

	return sanitized
}

/**
 * Build a full MCP tool function name from server and tool names.
 * The format is: mcp--{sanitized_server_name}--{sanitized_tool_name}
 *
 * The total length is capped at 64 characters to conform to API limits.
 *
 * @param serverName - The MCP server name
 * @param toolName - The tool name
 * @param scopeId - Optional scope of the build (createMcpToolAliasScope).
 * The caller's ledger records are released together when the scope ends,
 * so a replaced server's pair stops conflicting with its replacement.
 * Builds without a scope record for the whole process.
 *
 * @returns A sanitized function name in the format mcp--serverName--toolName
 */
export function computeMcpToolName(serverName: string, toolName: string): string {
	const sanitizedServer = sanitizeMcpName(serverName)
	const sanitizedTool = sanitizeMcpName(toolName)

	// Build the full name: mcp--{server}--{tool}
	const fullName = `${MCP_TOOL_PREFIX}${MCP_TOOL_SEPARATOR}${sanitizedServer}${MCP_TOOL_SEPARATOR}${sanitizedTool}`

	// Truncate if necessary (max 64 chars for Gemini)
	return fullName.length > 64 ? fullName.slice(0, 64) : fullName
}

/**
 * Record the original server and tool names under a function name that a
 * build is about to advertise. Callers that deduplicate or filter after
 * computing the name (getMcpServerTools) record only the pairs that survive
 * as advertised tools, so an unadvertised pair never turns a valid name
 * ambiguous (CR thread 4747545462).
 *
 * @param functionName - The exact function name being advertised
 * @param serverName - The MCP server name
 * @param toolName - The MCP tool name
 * @param scopeId - Optional scope of the build (createMcpToolAliasScope)
 */
export function recordMcpToolName(functionName: string, serverName: string, toolName: string, scopeId?: string): void {
	recordMcpToolAlias(functionName, serverName, toolName, scopeId)
}

/**
 * Build a full MCP tool function name from server and tool names and record
 * the original pair under it.
 *
 * The format is: mcp--{sanitized_server_name}--{sanitized_tool_name}
 * The total length is capped at 64 characters to conform to API limits.
 *
 * @param serverName - The MCP server name
 * @param toolName - The MCP tool name
 * @param scopeId - Optional scope of the build (createMcpToolAliasScope).
 * The caller's ledger records are released together when the scope ends,
 * so a replaced server's pair stops conflicting with its replacement.
 * Builds without a scope record for the whole process.
 *
 * @returns A sanitized function name in the format mcp--serverName--toolName
 */
export function buildMcpToolName(serverName: string, toolName: string, scopeId?: string): string {
	const functionName = computeMcpToolName(serverName, toolName)

	// The sanitized name may have lost characters (dots, spaces) or length.
	// Record the original pair under the exact name the model will call, so
	// parseMcpToolName can hand them back (issue #2338).
	recordMcpToolName(functionName, serverName, toolName, scopeId)

	return functionName
}

/**
 * One parse outcome: the pair plus, when the ledger resolved it, the exact
 * function name an advertisement used. An unresolved-but-not-ambiguous
 * name keeps the legacy split behavior.
 */
export interface McpToolNameParse {
	serverName: string
	toolName: string
	/** The recorded function name, when the ledger resolved the input. */
	advertisedName?: string
}

type McpLedgerLookup = McpToolNameParse | "ambiguous" | undefined

/**
 * Run the ledger lookups for one candidate name. The exact key answers
 * first; then the echo keys of the raw and the normalized form. A name
 * that carries both structural separators dashed ("mcp--svc--tool") skips
 * the echo lookups: the canonical form parses by its own separators, and
 * an echo lookup would let the other half of a hyphen/underscore boundary
 * pair resolve for it (CR thread 4747545501). The ambiguity checks still
 * read the echo space, so a conflicted echo refuses a canonical name too.
 * Echo keys fold "-" into "_", so an echo that also rewrites hyphens finds
 * the recorded binding or refuses a shared one instead of reaching the
 * legacy split (CR thread 4747545523).
 */
function ledgerLookup(mcpToolName: string, normalizedName: string): McpLedgerLookup {
	const exact = resolveMcpToolAlias(mcpToolName)
	if (exact) {
		return { serverName: exact.serverName, toolName: exact.toolName, advertisedName: mcpToolName }
	}

	const dashedSeparators = (mcpToolName.match(/--/g) ?? []).length >= 2
	if (!dashedSeparators) {
		const echo = resolveMcpToolEchoRecord(mcpToolName) ?? resolveMcpToolEchoRecord(normalizedName)
		if (echo) {
			return { serverName: echo.serverName, toolName: echo.toolName, advertisedName: echo.functionName }
		}
	}

	const ambiguous =
		isMcpToolNameAmbiguous(mcpToolName) ||
		isMcpToolNameAmbiguous(normalizedName) ||
		isMcpToolEchoAmbiguous(mcpToolName) ||
		isMcpToolEchoAmbiguous(normalizedName)
	return ambiguous ? "ambiguous" : undefined
}

function legacySplit(normalizedName: string): McpToolNameParse | null {
	// Normalize the name to handle both separator styles
	const prefix = MCP_TOOL_PREFIX + MCP_TOOL_SEPARATOR
	if (!normalizedName.startsWith(prefix)) {
		return null
	}

	// Remove the "mcp--" prefix
	const remainder = normalizedName.slice(prefix.length)

	// Split on the separator to get server and tool names
	const separatorIndex = remainder.indexOf(MCP_TOOL_SEPARATOR)
	if (separatorIndex === -1) {
		return null
	}

	const serverName = remainder.slice(0, separatorIndex)
	const toolName = remainder.slice(separatorIndex + MCP_TOOL_SEPARATOR.length)

	if (!serverName || !toolName) {
		return null
	}

	return {
		serverName,
		toolName,
	}
}

/**
 * Parse an MCP tool function name back into server and tool names.
 *
 * An explicit internal test seam: production resolves through
 * parseMcpToolNameResolved, which additionally carries the advertised
 * function name; this thin wrapper keeps the plain pair shape the specs
 * assert on.
 *
 * A name the ledger marks ambiguous resolves to null: it was advertised for
 * two different pairs, so no pair is safe to return.
 *
 * @param mcpToolName - The full MCP tool name (e.g., "mcp--weather--get_forecast" or "mcp__weather__get_forecast")
 * @returns An object with serverName and toolName, or null if parsing fails
 * @internal
 */
export function parseMcpToolName(mcpToolName: string): { serverName: string; toolName: string } | null {
	const parsed = parseMcpToolNameResolved(mcpToolName)
	return parsed ? { serverName: parsed.serverName, toolName: parsed.toolName } : null
}

/**
 * Parse an MCP tool function name, carrying the advertised function name
 * when the ledger resolved the input. The exact pair recorded when the name
 * was built wins first: sanitization may have deleted characters that the
 * legacy split can never restore (issue #2338). The echo lookups then cover
 * the rewrites models send, where a separator can overlap a hyphen or
 * underscore the name already carries and no split recovers the recorded
 * key (CR thread 4713678648). An ambiguous name resolves to null.
 *
 * @param mcpToolName - The full MCP tool name (e.g., "mcp--weather--get_forecast" or "mcp__weather__get_forecast")
 * @returns The parse with the advertised name when known, or null if parsing fails
 */
export function parseMcpToolNameResolved(mcpToolName: string): McpToolNameParse | null {
	const normalizedName = normalizeMcpToolName(mcpToolName)

	const lookup = ledgerLookup(mcpToolName, normalizedName)
	if (lookup === "ambiguous") {
		return null
	}
	if (lookup) {
		return { serverName: lookup.serverName, toolName: lookup.toolName, advertisedName: lookup.advertisedName }
	}

	// Names no build ever produced keep the legacy split behavior.
	return legacySplit(normalizedName)
}

/**
 * Why a model-sent MCP tool name must refuse, when it must. Returns a
 * message for a name the ledger marks ambiguous — two different pairs were
 * advertised under it, so no routing is safe — and undefined for any other
 * name. Callers turn the message into an explicit tool error, so the model
 * learns the refusal instead of seeing "Unknown tool" (CR thread
 * 4747545511).
 */
export function getMcpToolNameRejection(mcpToolName: string): string | undefined {
	if (!isMcpTool(mcpToolName)) {
		return undefined
	}
	const normalizedName = normalizeMcpToolName(mcpToolName)
	if (ledgerLookup(mcpToolName, normalizedName) !== "ambiguous") {
		return undefined
	}
	return (
		`Tool name "${mcpToolName}" is ambiguous: it was advertised for more than one ` +
		`MCP server and tool pair, so the call was refused instead of routing to the wrong server. ` +
		`The server list changed recently; ask for the current MCP tool list and call the advertised name again.`
	)
}

/**
 * Check if two tool names match using fuzzy comparison.
 * Treats hyphens and underscores as equivalent.
 *
 * @param name1 - First tool name
 * @param name2 - Second tool name
 * @returns true if the names match (treating - and _ as equivalent)
 */
export function toolNamesMatch(name1: string, name2: string): boolean {
	return normalizeForComparison(name1) === normalizeForComparison(name2)
}
