import type OpenAI from "openai"

import type { McpServer, McpTool } from "@roo-code/types"

import type { McpHub } from "../../../../../services/mcp/McpHub"

import { getMcpServerTools } from "../mcp_server"
import { buildMcpToolName, parseMcpToolName } from "../../../../../utils/mcp-name"
import {
	clearMcpToolAliases,
	createMcpToolAliasScope,
	endMcpToolAliasScope,
} from "../../../../../utils/mcp-name-ledger"

// Helper type to access function tools
type FunctionTool = OpenAI.Chat.ChatCompletionTool & { type: "function" }

// Helper to get the function property from a tool
const getFunction = (tool: OpenAI.Chat.ChatCompletionTool) => (tool as FunctionTool).function

describe("getMcpServerTools", () => {
	beforeEach(() => {
		// The build records into the process-wide ledger; isolate each test
		// from the records of earlier ones.
		clearMcpToolAliases()
	})

	afterEach(() => {
		clearMcpToolAliases()
	})

	const createMockTool = (name: string, description = "Test tool"): McpTool => ({
		name,
		description,
		inputSchema: {
			type: "object",
			properties: {},
		},
	})

	const createMockServer = (name: string, tools: McpTool[], source: "global" | "project" = "global"): McpServer => ({
		name,
		config: JSON.stringify({ type: "stdio", command: "test" }),
		status: "connected",
		source,
		tools,
	})

	// Each mock hub owns a fresh ledger scope, like a real hub's
	// per-generation scope (CR thread 4747545471).
	const createMockMcpHub = (servers: McpServer[], scopeId = createMcpToolAliasScope()): Partial<McpHub> => ({
		getServers: vi.fn().mockReturnValue(servers),
		getToolAliasScopeId: vi.fn().mockReturnValue(scopeId),
	})

	it("should return empty array when mcpHub is undefined", () => {
		const result = getMcpServerTools(undefined)
		expect(result).toEqual([])
	})

	it("should return empty array when no servers are available", () => {
		const mockHub = createMockMcpHub([])
		const result = getMcpServerTools(mockHub as McpHub)
		expect(result).toEqual([])
	})

	it("should generate tool definitions for server tools", () => {
		const server = createMockServer("testServer", [createMockTool("testTool")])
		const mockHub = createMockMcpHub([server])

		const result = getMcpServerTools(mockHub as McpHub)

		expect(result).toHaveLength(1)
		expect(result[0].type).toBe("function")
		expect(getFunction(result[0]).name).toBe("mcp--testServer--testTool")
		expect(getFunction(result[0]).description).toBe("Test tool")
	})

	it("should filter out tools with enabledForPrompt set to false", () => {
		const enabledTool = createMockTool("enabledTool")
		const disabledTool = { ...createMockTool("disabledTool"), enabledForPrompt: false }
		const server = createMockServer("testServer", [enabledTool, disabledTool])
		const mockHub = createMockMcpHub([server])

		const result = getMcpServerTools(mockHub as McpHub)

		expect(result).toHaveLength(1)
		expect(getFunction(result[0]).name).toBe("mcp--testServer--enabledTool")
	})

	it("should deduplicate tools when same server exists in both global and project configs", () => {
		const projectServer = createMockServer(
			"context7",
			[createMockTool("resolve-library-id", "Project description")],
			"project",
		)

		// McpHub.getServers() deduplicates with project servers taking priority
		// This test simulates the deduplicated result (only project server returned)
		const mockHub = createMockMcpHub([projectServer])

		const result = getMcpServerTools(mockHub as McpHub)

		// Should only have one tool (from project server)
		expect(result).toHaveLength(1)
		expect(getFunction(result[0]).name).toBe("mcp--context7--resolve-library-id")
		// Project server takes priority
		expect(getFunction(result[0]).description).toBe("Project description")
	})

	it("should allow tools with different names from the same server", () => {
		const server = createMockServer("testServer", [
			createMockTool("tool1"),
			createMockTool("tool2"),
			createMockTool("tool3"),
		])
		const mockHub = createMockMcpHub([server])

		const result = getMcpServerTools(mockHub as McpHub)

		expect(result).toHaveLength(3)
		const toolNames = result.map((t) => getFunction(t).name)
		expect(toolNames).toContain("mcp--testServer--tool1")
		expect(toolNames).toContain("mcp--testServer--tool2")
		expect(toolNames).toContain("mcp--testServer--tool3")
	})

	it("should allow tools with same name from different servers", () => {
		const server1 = createMockServer("server1", [createMockTool("commonTool")])
		const server2 = createMockServer("server2", [createMockTool("commonTool")])
		const mockHub = createMockMcpHub([server1, server2])

		const result = getMcpServerTools(mockHub as McpHub)

		expect(result).toHaveLength(2)
		const toolNames = result.map((t) => getFunction(t).name)
		expect(toolNames).toContain("mcp--server1--commonTool")
		expect(toolNames).toContain("mcp--server2--commonTool")
	})

	it("should skip servers without tools", () => {
		const serverWithTools = createMockServer("withTools", [createMockTool("tool1")])
		const serverWithoutTools = createMockServer("withoutTools", [])
		const serverWithUndefinedTools: McpServer = {
			...createMockServer("undefinedTools", []),
			tools: undefined,
		}
		const mockHub = createMockMcpHub([serverWithTools, serverWithoutTools, serverWithUndefinedTools])

		const result = getMcpServerTools(mockHub as McpHub)

		expect(result).toHaveLength(1)
		expect(getFunction(result[0]).name).toBe("mcp--withTools--tool1")
	})

	it("should include required fields from tool schema", () => {
		const toolWithRequired: McpTool = {
			name: "toolWithRequired",
			description: "Tool with required fields",
			inputSchema: {
				type: "object",
				properties: {
					requiredField: { type: "string" },
					optionalField: { type: "number" },
				},
				required: ["requiredField"],
			},
		}
		const server = createMockServer("testServer", [toolWithRequired])
		const mockHub = createMockMcpHub([server])

		const result = getMcpServerTools(mockHub as McpHub)

		expect(result).toHaveLength(1)
		// additionalProperties: false should only be on the root object type, not on primitive types
		expect(getFunction(result[0]).parameters).toEqual({
			type: "object",
			properties: {
				requiredField: { type: "string" },
				optionalField: { type: "number" },
			},
			additionalProperties: false,
			required: ["requiredField"],
		})
	})

	it("should not include required field when schema has no required fields", () => {
		const toolWithoutRequired: McpTool = {
			name: "toolWithoutRequired",
			description: "Tool without required fields",
			inputSchema: {
				type: "object",
				properties: {
					optionalField: { type: "string" },
				},
			},
		}
		const server = createMockServer("testServer", [toolWithoutRequired])
		const mockHub = createMockMcpHub([server])

		const result = getMcpServerTools(mockHub as McpHub)

		expect(result).toHaveLength(1)
		// additionalProperties: false should only be on the root object type, not on primitive types
		expect(getFunction(result[0]).parameters).toEqual({
			type: "object",
			properties: {
				optionalField: { type: "string" },
			},
			additionalProperties: false,
		})
		expect(getFunction(result[0]).parameters).not.toHaveProperty("required")
	})
	describe("allowedServers filtering", () => {
		it("should return all tools when allowedServers is undefined", () => {
			const server1 = createMockServer("server1", [createMockTool("tool1")])
			const server2 = createMockServer("server2", [createMockTool("tool2")])
			const mockHub = createMockMcpHub([server1, server2])

			const result = getMcpServerTools(mockHub as McpHub, undefined)

			expect(result).toHaveLength(2)
			const toolNames = result.map((t) => getFunction(t).name)
			expect(toolNames).toContain("mcp--server1--tool1")
			expect(toolNames).toContain("mcp--server2--tool2")
		})

		it("should return only tools from allowed servers when allowedServers is provided", () => {
			const server1 = createMockServer("server1", [createMockTool("tool1")])
			const server2 = createMockServer("server2", [createMockTool("tool2")])
			const server3 = createMockServer("server3", [createMockTool("tool3")])
			const mockHub = createMockMcpHub([server1, server2, server3])

			const result = getMcpServerTools(mockHub as McpHub, ["server1", "server3"])

			expect(result).toHaveLength(2)
			const toolNames = result.map((t) => getFunction(t).name)
			expect(toolNames).toContain("mcp--server1--tool1")
			expect(toolNames).toContain("mcp--server3--tool3")
			expect(toolNames).not.toContain("mcp--server2--tool2")
		})

		it("should return empty array when allowedServers is empty array", () => {
			const server1 = createMockServer("server1", [createMockTool("tool1")])
			const server2 = createMockServer("server2", [createMockTool("tool2")])
			const mockHub = createMockMcpHub([server1, server2])

			const result = getMcpServerTools(mockHub as McpHub, [])

			expect(result).toEqual([])
		})

		it("should ignore server names in allowedServers not found in hub", () => {
			const server1 = createMockServer("server1", [createMockTool("tool1")])
			const mockHub = createMockMcpHub([server1])

			const result = getMcpServerTools(mockHub as McpHub, ["server1", "nonexistent-server"])

			expect(result).toHaveLength(1)
			expect(getFunction(result[0]).name).toBe("mcp--server1--tool1")
		})
	})

	describe("ledger recording", () => {
		it("records only the first occurrence of a duplicate name", () => {
			// CR thread 4747545453: the record must happen after the
			// duplicate skip. Both tools sanitize to the same function name;
			// first occurrence wins, so only its pair may be recorded - a
			// recorded loser would make the advertised name ambiguous and
			// refuse every call.
			const first = createMockServer("read.server", [createMockTool("file")])
			const second = createMockServer("readserver", [createMockTool("file")])
			const mockHub = createMockMcpHub([first, second])

			const result = getMcpServerTools(mockHub as McpHub)

			expect(result).toHaveLength(1)
			expect(getFunction(result[0]).name).toBe("mcp--readserver--file")
			expect(parseMcpToolName("mcp--readserver--file")).toStrictEqual({
				serverName: "read.server",
				toolName: "file",
			})
		})

		it("records only the pairs the returned list advertises", () => {
			// CR thread 4747545462: a tool the build never advertises (the
			// mode filter runs after this record; a different allowlist
			// request can share the scope) must not leave a record. The
			// prompt-disabled duplicate carries a different original name
			// ("d.up" vs "dup", CR thread 4802034453): both sanitize to the
			// same advertised name, so a wrongly recorded disabled tool
			// binds a second pair to the name and parseMcpToolName refuses
			// it - the old same-name fixture could not see that.
			const disabledDuplicate = { ...createMockTool("d.up"), enabledForPrompt: false }
			const enabled = createMockTool("dup")
			const server = createMockServer("filter.srv", [disabledDuplicate, enabled])
			const mockHub = createMockMcpHub([server])

			const result = getMcpServerTools(mockHub as McpHub)

			expect(result).toHaveLength(1)
			expect(getFunction(result[0]).name).toBe("mcp--filtersrv--dup")
			expect(parseMcpToolName("mcp--filtersrv--dup")).toStrictEqual({
				serverName: "filter.srv",
				toolName: "dup",
			})
		})

		it("releases the record when the hub's scope ends", () => {
			// CR thread 4747545471: the scope call is required, and ending
			// the hub's scope (the hub rotates it on a server-list change)
			// must release the record. A colliding pair advertised by the
			// next generation then resolves to itself instead of finding
			// the dead advertisement still live under the same name.
			const scope = createMcpToolAliasScope()
			const server = createMockServer("one.server", [createMockTool("tool")])
			const mockHub = createMockMcpHub([server], scope)

			getMcpServerTools(mockHub as McpHub)

			endMcpToolAliasScope(scope)

			const nextScope = createMcpToolAliasScope()
			buildMcpToolName("oneserver", "tool", nextScope)
			expect(parseMcpToolName("mcp--oneserver--tool")).toStrictEqual({
				serverName: "oneserver",
				toolName: "tool",
			})
		})
	})
})
