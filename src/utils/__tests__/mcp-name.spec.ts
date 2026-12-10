import {
	sanitizeMcpName,
	buildMcpToolName,
	parseMcpToolName,
	normalizeMcpToolName,
	normalizeForComparison,
	toolNamesMatch,
	isMcpTool,
	getMcpToolNameRejection,
	MCP_TOOL_SEPARATOR,
	MCP_TOOL_PREFIX,
} from "../mcp-name"
import { clearMcpToolAliases, createMcpToolAliasScope, recordMcpToolAlias } from "../mcp-name-ledger"

describe("mcp-name utilities", () => {
	beforeEach(() => {
		// buildMcpToolName records into the process-wide ledger; isolate
		// each test from the records of earlier ones (CR thread 4747545579).
		clearMcpToolAliases()
	})

	afterEach(() => {
		clearMcpToolAliases()
	})
	describe("constants", () => {
		it("should have correct separator and prefix", () => {
			expect(MCP_TOOL_SEPARATOR).toBe("--")
			expect(MCP_TOOL_PREFIX).toBe("mcp")
		})
	})

	describe("normalizeForComparison", () => {
		it("should convert hyphens to underscores", () => {
			expect(normalizeForComparison("get-user-profile")).toBe("get_user_profile")
		})

		it("should not modify strings without hyphens", () => {
			expect(normalizeForComparison("get_user_profile")).toBe("get_user_profile")
			expect(normalizeForComparison("tool")).toBe("tool")
		})

		it("should handle mixed hyphens and underscores", () => {
			expect(normalizeForComparison("get-user_profile")).toBe("get_user_profile")
		})

		it("should handle multiple hyphens", () => {
			expect(normalizeForComparison("mcp--server--tool")).toBe("mcp__server__tool")
		})
	})

	describe("toolNamesMatch", () => {
		it("should match identical names", () => {
			expect(toolNamesMatch("get_user", "get_user")).toBe(true)
			expect(toolNamesMatch("get-user", "get-user")).toBe(true)
		})

		it("should match names with hyphens vs underscores", () => {
			expect(toolNamesMatch("get-user", "get_user")).toBe(true)
			expect(toolNamesMatch("get_user", "get-user")).toBe(true)
		})

		it("should match complex MCP tool names", () => {
			expect(toolNamesMatch("mcp--server--get-user-profile", "mcp__server__get_user_profile")).toBe(true)
		})

		it("should not match different names", () => {
			expect(toolNamesMatch("get_user", "get_profile")).toBe(false)
		})
	})

	describe("isMcpTool", () => {
		it("should return true for valid MCP tool names with hyphens", () => {
			expect(isMcpTool("mcp--server--tool")).toBe(true)
			expect(isMcpTool("mcp--my_server--get_forecast")).toBe(true)
			expect(isMcpTool("mcp--server--get-user-profile")).toBe(true)
		})

		it("should return true for MCP tool names with underscore separators", () => {
			// Models may convert hyphens to underscores
			expect(isMcpTool("mcp__server__tool")).toBe(true)
			expect(isMcpTool("mcp__my_server__get_forecast")).toBe(true)
		})

		it("should return false for non-MCP tool names", () => {
			expect(isMcpTool("server--tool")).toBe(false)
			expect(isMcpTool("tool")).toBe(false)
			expect(isMcpTool("read_file")).toBe(false)
			expect(isMcpTool("")).toBe(false)
		})

		it("should return false for old single-underscore format", () => {
			expect(isMcpTool("mcp_server_tool")).toBe(false)
		})

		it("should return false for partial prefix", () => {
			expect(isMcpTool("mcp-server")).toBe(false)
			expect(isMcpTool("mcp")).toBe(false)
		})
	})

	describe("sanitizeMcpName", () => {
		it("should return underscore placeholder for empty input", () => {
			expect(sanitizeMcpName("")).toBe("_")
		})

		it("should replace spaces with underscores", () => {
			expect(sanitizeMcpName("my server")).toBe("my_server")
			expect(sanitizeMcpName("server name here")).toBe("server_name_here")
		})

		it("should remove invalid characters", () => {
			expect(sanitizeMcpName("server@name!")).toBe("servername")
			expect(sanitizeMcpName("test#$%^&*()")).toBe("test")
		})

		it("should keep alphanumeric, underscores, and hyphens", () => {
			expect(sanitizeMcpName("server_name")).toBe("server_name")
			expect(sanitizeMcpName("server-name")).toBe("server-name")
			expect(sanitizeMcpName("Server123")).toBe("Server123")
		})

		it("should remove dots and colons for AWS Bedrock compatibility", () => {
			// Dots and colons are NOT allowed due to AWS Bedrock restrictions
			expect(sanitizeMcpName("server.name")).toBe("servername")
			expect(sanitizeMcpName("server:name")).toBe("servername")
			// Hyphens are preserved
			expect(sanitizeMcpName("awslabs.aws-documentation-mcp-server")).toBe("awslabsaws-documentation-mcp-server")
		})

		it("should prepend underscore if name starts with non-letter/underscore", () => {
			expect(sanitizeMcpName("123server")).toBe("_123server")
			// Hyphen at start still needs underscore prefix (function names must start with letter/underscore)
			expect(sanitizeMcpName("-server")).toBe("_-server")
			// Dots are removed, so ".server" becomes "server" which starts with a letter
			expect(sanitizeMcpName(".server")).toBe("server")
		})

		it("should not modify names that start with letter or underscore", () => {
			expect(sanitizeMcpName("server")).toBe("server")
			expect(sanitizeMcpName("_server")).toBe("_server")
			expect(sanitizeMcpName("Server")).toBe("Server")
		})

		it("should replace double-hyphen sequences with single hyphen to avoid separator conflicts", () => {
			expect(sanitizeMcpName("server--name")).toBe("server-name")
			expect(sanitizeMcpName("test---server")).toBe("test-server")
			expect(sanitizeMcpName("my----tool")).toBe("my-tool")
		})

		it("should handle complex names with multiple issues", () => {
			expect(sanitizeMcpName("My Server @ Home!")).toBe("My_Server__Home")
			expect(sanitizeMcpName("123-test server")).toBe("_123-test_server")
		})

		it("should return placeholder for names that become empty after sanitization", () => {
			expect(sanitizeMcpName("@#$%")).toBe("_unnamed")
			// Spaces become underscores, which is a valid character, so it returns "_"
			expect(sanitizeMcpName("   ")).toBe("_")
		})

		it("should preserve hyphens in tool names", () => {
			// Hyphens are preserved, not encoded
			expect(sanitizeMcpName("atlassian-jira_search")).toBe("atlassian-jira_search")
			expect(sanitizeMcpName("atlassian-confluence_search")).toBe("atlassian-confluence_search")
		})
	})

	describe("buildMcpToolName", () => {
		it("should build tool name with mcp-- prefix and -- separators", () => {
			expect(buildMcpToolName("server", "tool")).toBe("mcp--server--tool")
		})

		it("should sanitize both server and tool names", () => {
			expect(buildMcpToolName("my server", "my tool")).toBe("mcp--my_server--my_tool")
		})

		it("should handle names with special characters", () => {
			expect(buildMcpToolName("server@name", "tool!name")).toBe("mcp--servername--toolname")
		})

		it("should truncate long names to 64 characters", () => {
			const longServer = "a".repeat(50)
			const longTool = "b".repeat(50)
			const result = buildMcpToolName(longServer, longTool)
			expect(result.length).toBeLessThanOrEqual(64)
			expect(result.startsWith("mcp--")).toBe(true)
		})

		it("should handle names starting with numbers", () => {
			expect(buildMcpToolName("123server", "456tool")).toBe("mcp--_123server--_456tool")
		})

		it("should preserve underscores in server and tool names", () => {
			expect(buildMcpToolName("my_server", "my_tool")).toBe("mcp--my_server--my_tool")
		})

		it("should preserve hyphens in tool names", () => {
			// Hyphens are preserved (not encoded)
			expect(buildMcpToolName("onellm", "atlassian-jira_search")).toBe("mcp--onellm--atlassian-jira_search")
		})

		it("should handle tool names with multiple hyphens", () => {
			expect(buildMcpToolName("server", "get-user-profile")).toBe("mcp--server--get-user-profile")
		})
	})

	describe("getMcpToolNameRejection", () => {
		it("returns the refusal for an ambiguous MCP name", () => {
			// CR review 6191890898, Regression Evidence: two live pairs under
			// one function name make the ledger refuse it, and the presenter
			// must carry that refusal to the model.
			const scopeOne = createMcpToolAliasScope()
			const scopeTwo = createMcpToolAliasScope()
			recordMcpToolAlias("mcp--oneserver--tool", "one.server", "tool", scopeOne)
			recordMcpToolAlias("mcp--oneserver--tool", "oneserver", "tool", scopeTwo)
			const rejection = getMcpToolNameRejection("mcp--oneserver--tool")
			expect(rejection).toContain("ambiguous")
			expect(rejection).toContain("mcp--oneserver--tool")
		})

		it("returns undefined for an unrecorded mcp-- name", () => {
			expect(getMcpToolNameRejection("mcp--unknown--tool")).toBeUndefined()
		})

		it("returns undefined for a non-MCP name", () => {
			expect(getMcpToolNameRejection("read_file")).toBeUndefined()
		})

		it("returns undefined for a recorded, unambiguous name", () => {
			buildMcpToolName("one.server", "tool", createMcpToolAliasScope())
			expect(getMcpToolNameRejection("mcp--oneserver--tool")).toBeUndefined()
		})

		it("refuses an echoed name whose echo key binds two pairs", () => {
			// The echo rewrite folds separators, so a model-sent mcp__ echo
			// of a conflicted name refuses too (CR thread 4747545523).
			const scopeOne = createMcpToolAliasScope()
			const scopeTwo = createMcpToolAliasScope()
			recordMcpToolAlias("mcp--oneserver--tool", "one.server", "tool", scopeOne)
			recordMcpToolAlias("mcp--oneserver--tool", "oneserver", "tool", scopeTwo)
			expect(getMcpToolNameRejection("mcp__oneserver__tool")).toContain("ambiguous")
		})
	})

	describe("parseMcpToolName", () => {
		it("should parse valid mcp tool names with hyphen separators", () => {
			expect(parseMcpToolName("mcp--server--tool")).toEqual({
				serverName: "server",
				toolName: "tool",
			})
		})

		it("should parse MCP tool names with underscore separators (model output)", () => {
			// Models may convert hyphens to underscores
			expect(parseMcpToolName("mcp__server__tool")).toEqual({
				serverName: "server",
				toolName: "tool",
			})
		})

		it("should return null for non-mcp tool names", () => {
			expect(parseMcpToolName("server--tool")).toBeNull()
			expect(parseMcpToolName("tool")).toBeNull()
		})

		it("should return null for old single-underscore format", () => {
			expect(parseMcpToolName("mcp_server_tool")).toBeNull()
		})

		it("should handle tool names with underscores", () => {
			expect(parseMcpToolName("mcp--server--tool_name")).toEqual({
				serverName: "server",
				toolName: "tool_name",
			})
		})

		it("should correctly handle server names with underscores", () => {
			expect(parseMcpToolName("mcp--my_server--tool")).toEqual({
				serverName: "my_server",
				toolName: "tool",
			})
		})

		it("should handle both server and tool names with underscores", () => {
			expect(parseMcpToolName("mcp--my_server--get_forecast")).toEqual({
				serverName: "my_server",
				toolName: "get_forecast",
			})
		})

		it("should handle server names containing double underscores", () => {
			expect(parseMcpToolName("mcp--my__server--do_thing")).toEqual({
				serverName: "my__server",
				toolName: "do_thing",
			})
		})

		it("should handle tool names with hyphens", () => {
			expect(parseMcpToolName("mcp--onellm--atlassian-jira_search")).toEqual({
				serverName: "onellm",
				toolName: "atlassian-jira_search",
			})
		})

		it("should return null for malformed names", () => {
			expect(parseMcpToolName("mcp--")).toBeNull()
			expect(parseMcpToolName("mcp--server")).toBeNull()
		})

		it("resolves mixed-separator echoes of an advertised name", () => {
			// normalizeMcpToolName picks a single separator for the whole
			// split, so a mixed-separator echo stays unnormalized; the
			// ledger echo lookup resolves it through its recorded key
			// instead. This test covers only the parse function: production
			// reaches the same resolution through parseToolCall, whose
			// isMcpTool gate forwards every MCP-shaped name, mixed
			// separators included (CR thread 4747545572). A mixed name that
			// was never advertised still fails.
			buildMcpToolName("server", "tool")
			expect(parseMcpToolName("mcp__server--tool")).toStrictEqual({
				serverName: "server",
				toolName: "tool",
			})
			expect(parseMcpToolName("mcp--server__tool")).toStrictEqual({
				serverName: "server",
				toolName: "tool",
			})
			expect(parseMcpToolName("mcp__other--tool")).toBeNull()
		})
	})

	describe("normalizeMcpToolName", () => {
		it("should convert underscore separators to hyphen separators", () => {
			expect(normalizeMcpToolName("mcp__server__tool")).toBe("mcp--server--tool")
		})

		it("should not modify names that already have hyphen separators", () => {
			expect(normalizeMcpToolName("mcp--server--tool")).toBe("mcp--server--tool")
		})

		it("should not modify non-MCP tool names", () => {
			expect(normalizeMcpToolName("read_file")).toBe("read_file")
			expect(normalizeMcpToolName("some__tool")).toBe("some__tool")
		})

		it("should preserve underscores within names while normalizing separators", () => {
			// Model outputs: mcp__my_server__get_user_profile
			// Should become: mcp--my_server--get_user_profile (preserving underscores in names)
			expect(normalizeMcpToolName("mcp__my_server__get_user_profile")).toBe("mcp--my_server--get_user_profile")
		})

		it("should handle tool names that originally had hyphens (converted by model)", () => {
			// Original: mcp--server--get-user-profile
			// Model outputs: mcp__server__get_user_profile (hyphens converted to underscores)
			// Normalized: mcp--server--get_user_profile
			expect(normalizeMcpToolName("mcp__server__get_user_profile")).toBe("mcp--server--get_user_profile")
		})

		it("should preserve double underscores in server names", () => {
			expect(normalizeMcpToolName("mcp--my__server--do_thing")).toBe("mcp--my__server--do_thing")
		})

		it("should return names with mixed separators unchanged (unsupported)", () => {
			// A single separator style is chosen for the entire split, so names
			// mixing "--" and "__" separators cannot be normalized
			expect(normalizeMcpToolName("mcp__server--tool")).toBe("mcp__server--tool")
			expect(normalizeMcpToolName("mcp--server__tool")).toBe("mcp--server__tool")
		})
	})

	describe("roundtrip behavior", () => {
		it("should be able to parse names that were built", () => {
			const toolName = buildMcpToolName("server", "tool")
			const parsed = parseMcpToolName(toolName)
			expect(parsed).toEqual({
				serverName: "server",
				toolName: "tool",
			})
		})

		it("should preserve names through roundtrip with underscores", () => {
			const toolName = buildMcpToolName("my_server", "get_forecast")
			const parsed = parseMcpToolName(toolName)
			expect(parsed).toEqual({
				serverName: "my_server",
				toolName: "get_forecast",
			})
		})

		it("should return the original names although spaces became underscores", () => {
			// The ledger returns what was advertised, not the sanitized form.
			const toolName = buildMcpToolName("my server", "get tool")
			const parsed = parseMcpToolName(toolName)
			expect(parsed).toEqual({
				serverName: "my server",
				toolName: "get tool",
			})
		})

		it("should handle complex server and tool names", () => {
			const toolName = buildMcpToolName("Weather API", "get_current_forecast")
			const parsed = parseMcpToolName(toolName)
			expect(parsed).toEqual({
				serverName: "Weather API",
				toolName: "get_current_forecast",
			})
		})

		it("should preserve hyphens through roundtrip", () => {
			// Build with hyphens in tool name
			const toolName = buildMcpToolName("onellm", "atlassian-jira_search")
			expect(toolName).toBe("mcp--onellm--atlassian-jira_search")

			// Parse directly
			const parsed = parseMcpToolName(toolName)
			expect(parsed).toEqual({
				serverName: "onellm",
				toolName: "atlassian-jira_search",
			})
		})

		it("should handle tool names with multiple hyphens", () => {
			const toolName = buildMcpToolName("server", "get-user-profile")
			const parsed = parseMcpToolName(toolName)
			expect(parsed).toEqual({
				serverName: "server",
				toolName: "get-user-profile",
			})
		})

		it("should roundtrip server names containing double underscores", () => {
			const toolName = buildMcpToolName("my__server", "do_thing")
			expect(toolName).toBe("mcp--my__server--do_thing")

			const parsed = parseMcpToolName(toolName)
			expect(parsed).toEqual({
				serverName: "my__server",
				toolName: "do_thing",
			})
		})
	})

	describe("model compatibility - full flow", () => {
		it("should handle the complete flow when model preserves hyphens", () => {
			// Step 1: Build the tool name
			const builtName = buildMcpToolName("onellm", "atlassian-jira_search")
			expect(builtName).toBe("mcp--onellm--atlassian-jira_search")

			// Step 2: Model outputs as-is (no mangling)
			const modelOutput = "mcp--onellm--atlassian-jira_search"

			// Step 3: Normalize (no change needed)
			const normalizedName = normalizeMcpToolName(modelOutput)
			expect(normalizedName).toBe("mcp--onellm--atlassian-jira_search")

			// Step 4: Parse
			const parsed = parseMcpToolName(normalizedName)
			expect(parsed).toEqual({
				serverName: "onellm",
				toolName: "atlassian-jira_search",
			})
		})

		it("should handle the complete flow when model converts separators only", () => {
			// Step 1: Build the tool name
			const builtName = buildMcpToolName("onellm", "atlassian-jira_search")
			expect(builtName).toBe("mcp--onellm--atlassian-jira_search")

			// Step 2: Model converts -- separators to __
			const modelOutput = "mcp__onellm__atlassian-jira_search"

			// Step 3: Normalize the separators back
			const normalizedName = normalizeMcpToolName(modelOutput)
			expect(normalizedName).toBe("mcp--onellm--atlassian-jira_search")

			// Step 4: Parse
			const parsed = parseMcpToolName(normalizedName)
			expect(parsed).toEqual({
				serverName: "onellm",
				toolName: "atlassian-jira_search",
			})
		})

		it("should handle the complete flow when model converts ALL hyphens to underscores", () => {
			// Step 1: Build the tool name
			const builtName = buildMcpToolName("onellm", "atlassian-jira_search")
			expect(builtName).toBe("mcp--onellm--atlassian-jira_search")

			// Step 2: Model converts ALL hyphens to underscores
			const modelOutput = "mcp__onellm__atlassian_jira_search"

			// Step 3: Normalize
			const normalizedName = normalizeMcpToolName(modelOutput)
			expect(normalizedName).toBe("mcp--onellm--atlassian_jira_search")

			// Step 4: Parse the RAW model output (what parseToolCall forwards).
			// The raw echo carries no dashed separator, so the ledger's echo
			// key - which folds "-" into "_" - answers with the ORIGINAL
			// pair instead of the legacy split's underscored wire form (CR
			// thread 4747545523).
			const parsed = parseMcpToolName(modelOutput)
			expect(parsed).toEqual({
				serverName: "onellm",
				toolName: "atlassian-jira_search",
			})

			// Step 5: fuzzy matching still holds for the original tool
			expect(toolNamesMatch("atlassian-jira_search", parsed!.toolName)).toBe(true)
		})

		it("should handle tool names with multiple hyphens through the full flow", () => {
			// Build
			const builtName = buildMcpToolName("server", "get-user-profile")
			expect(builtName).toBe("mcp--server--get-user-profile")

			// Model converts all hyphens to underscores
			const modelOutput = "mcp__server__get_user_profile"

			// Normalize
			const normalizedName = normalizeMcpToolName(modelOutput)
			expect(normalizedName).toBe("mcp--server--get_user_profile")

			// Parse the RAW model output: the folded echo key answers, so
			// the ORIGINAL hyphenated pair comes back (CR thread
			// 4747545523). The canonical dashed form keeps the legacy split
			// by design (a canonical name parses by its own separators, CR
			// thread 4747545501).
			const parsed = parseMcpToolName(modelOutput)
			expect(parsed).toEqual({
				serverName: "server",
				toolName: "get-user-profile",
			})

			// Use fuzzy matching to find the original tool
			expect(toolNamesMatch("get-user-profile", parsed!.toolName)).toBe(true)
		})
	})

	describe("edge cases", () => {
		it("should handle very long tool names by truncating", () => {
			const longServer = "very-long-server-name-that-exceeds"
			const longTool = "very-long-tool-name-that-also-exceeds"
			const result = buildMcpToolName(longServer, longTool)

			expect(result.length).toBeLessThanOrEqual(64)
			// Should still be parseable
			const parsed = parseMcpToolName(result)
			expect(parsed).not.toBeNull()
			expect(parsed?.serverName).toBeDefined()
		})

		it("should handle server names with hyphens", () => {
			const toolName = buildMcpToolName("my-server", "tool")
			expect(toolName).toBe("mcp--my-server--tool")

			const parsed = parseMcpToolName(toolName)
			expect(parsed).toEqual({
				serverName: "my-server",
				toolName: "tool",
			})
		})

		it("should handle both server and tool names with hyphens", () => {
			const toolName = buildMcpToolName("my-server", "get-user")
			expect(toolName).toBe("mcp--my-server--get-user")

			// When model converts all hyphens, the folded echo key resolves
			// the recorded original pair - not a legacy split of the wire
			// form (CR thread 4747545523).
			const modelOutput = "mcp__my_server__get_user"
			const parsed = parseMcpToolName(modelOutput)

			expect(parsed).toEqual({
				serverName: "my-server",
				toolName: "get-user",
			})

			// Fuzzy match should work
			expect(toolNamesMatch("my-server", parsed!.serverName)).toBe(true)
			expect(toolNamesMatch("get-user", parsed!.toolName)).toBe(true)
		})
	})
})
