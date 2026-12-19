import { getMcpServerTools } from "../mcp_server";
// Helper to get the function property from a tool
const getFunction = (tool) => tool.function;
describe("getMcpServerTools", () => {
    const createMockTool = (name, description = "Test tool") => ({
        name,
        description,
        inputSchema: {
            type: "object",
            properties: {},
        },
    });
    const createMockServer = (name, tools, source = "global") => ({
        name,
        config: JSON.stringify({ type: "stdio", command: "test" }),
        status: "connected",
        source,
        tools,
    });
    const createMockMcpHub = (servers) => ({
        getServers: vi.fn().mockReturnValue(servers),
    });
    it("should return empty array when mcpHub is undefined", () => {
        const result = getMcpServerTools(undefined);
        expect(result).toEqual([]);
    });
    it("should return empty array when no servers are available", () => {
        const mockHub = createMockMcpHub([]);
        const result = getMcpServerTools(mockHub);
        expect(result).toEqual([]);
    });
    it("should generate tool definitions for server tools", () => {
        const server = createMockServer("testServer", [createMockTool("testTool")]);
        const mockHub = createMockMcpHub([server]);
        const result = getMcpServerTools(mockHub);
        expect(result).toHaveLength(1);
        expect(result[0].type).toBe("function");
        expect(getFunction(result[0]).name).toBe("mcp--testServer--testTool");
        expect(getFunction(result[0]).description).toBe("Test tool");
    });
    it("should filter out tools with enabledForPrompt set to false", () => {
        const enabledTool = createMockTool("enabledTool");
        const disabledTool = { ...createMockTool("disabledTool"), enabledForPrompt: false };
        const server = createMockServer("testServer", [enabledTool, disabledTool]);
        const mockHub = createMockMcpHub([server]);
        const result = getMcpServerTools(mockHub);
        expect(result).toHaveLength(1);
        expect(getFunction(result[0]).name).toBe("mcp--testServer--enabledTool");
    });
    it("should deduplicate tools when same server exists in both global and project configs", () => {
        const projectServer = createMockServer("context7", [createMockTool("resolve-library-id", "Project description")], "project");
        // McpHub.getServers() deduplicates with project servers taking priority
        // This test simulates the deduplicated result (only project server returned)
        const mockHub = createMockMcpHub([projectServer]);
        const result = getMcpServerTools(mockHub);
        // Should only have one tool (from project server)
        expect(result).toHaveLength(1);
        expect(getFunction(result[0]).name).toBe("mcp--context7--resolve-library-id");
        // Project server takes priority
        expect(getFunction(result[0]).description).toBe("Project description");
    });
    it("should allow tools with different names from the same server", () => {
        const server = createMockServer("testServer", [
            createMockTool("tool1"),
            createMockTool("tool2"),
            createMockTool("tool3"),
        ]);
        const mockHub = createMockMcpHub([server]);
        const result = getMcpServerTools(mockHub);
        expect(result).toHaveLength(3);
        const toolNames = result.map((t) => getFunction(t).name);
        expect(toolNames).toContain("mcp--testServer--tool1");
        expect(toolNames).toContain("mcp--testServer--tool2");
        expect(toolNames).toContain("mcp--testServer--tool3");
    });
    it("should allow tools with same name from different servers", () => {
        const server1 = createMockServer("server1", [createMockTool("commonTool")]);
        const server2 = createMockServer("server2", [createMockTool("commonTool")]);
        const mockHub = createMockMcpHub([server1, server2]);
        const result = getMcpServerTools(mockHub);
        expect(result).toHaveLength(2);
        const toolNames = result.map((t) => getFunction(t).name);
        expect(toolNames).toContain("mcp--server1--commonTool");
        expect(toolNames).toContain("mcp--server2--commonTool");
    });
    it("should skip servers without tools", () => {
        const serverWithTools = createMockServer("withTools", [createMockTool("tool1")]);
        const serverWithoutTools = createMockServer("withoutTools", []);
        const serverWithUndefinedTools = {
            ...createMockServer("undefinedTools", []),
            tools: undefined,
        };
        const mockHub = createMockMcpHub([serverWithTools, serverWithoutTools, serverWithUndefinedTools]);
        const result = getMcpServerTools(mockHub);
        expect(result).toHaveLength(1);
        expect(getFunction(result[0]).name).toBe("mcp--withTools--tool1");
    });
    it("should include required fields from tool schema", () => {
        const toolWithRequired = {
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
        };
        const server = createMockServer("testServer", [toolWithRequired]);
        const mockHub = createMockMcpHub([server]);
        const result = getMcpServerTools(mockHub);
        expect(result).toHaveLength(1);
        // additionalProperties: false should only be on the root object type, not on primitive types
        expect(getFunction(result[0]).parameters).toEqual({
            type: "object",
            properties: {
                requiredField: { type: "string" },
                optionalField: { type: "number" },
            },
            additionalProperties: false,
            required: ["requiredField"],
        });
    });
    it("should not include required field when schema has no required fields", () => {
        const toolWithoutRequired = {
            name: "toolWithoutRequired",
            description: "Tool without required fields",
            inputSchema: {
                type: "object",
                properties: {
                    optionalField: { type: "string" },
                },
            },
        };
        const server = createMockServer("testServer", [toolWithoutRequired]);
        const mockHub = createMockMcpHub([server]);
        const result = getMcpServerTools(mockHub);
        expect(result).toHaveLength(1);
        // additionalProperties: false should only be on the root object type, not on primitive types
        expect(getFunction(result[0]).parameters).toEqual({
            type: "object",
            properties: {
                optionalField: { type: "string" },
            },
            additionalProperties: false,
        });
        expect(getFunction(result[0]).parameters).not.toHaveProperty("required");
    });
    describe("allowedServers filtering", () => {
        it("should return all tools when allowedServers is undefined", () => {
            const server1 = createMockServer("server1", [createMockTool("tool1")]);
            const server2 = createMockServer("server2", [createMockTool("tool2")]);
            const mockHub = createMockMcpHub([server1, server2]);
            const result = getMcpServerTools(mockHub, undefined);
            expect(result).toHaveLength(2);
            const toolNames = result.map((t) => getFunction(t).name);
            expect(toolNames).toContain("mcp--server1--tool1");
            expect(toolNames).toContain("mcp--server2--tool2");
        });
        it("should return only tools from allowed servers when allowedServers is provided", () => {
            const server1 = createMockServer("server1", [createMockTool("tool1")]);
            const server2 = createMockServer("server2", [createMockTool("tool2")]);
            const server3 = createMockServer("server3", [createMockTool("tool3")]);
            const mockHub = createMockMcpHub([server1, server2, server3]);
            const result = getMcpServerTools(mockHub, ["server1", "server3"]);
            expect(result).toHaveLength(2);
            const toolNames = result.map((t) => getFunction(t).name);
            expect(toolNames).toContain("mcp--server1--tool1");
            expect(toolNames).toContain("mcp--server3--tool3");
            expect(toolNames).not.toContain("mcp--server2--tool2");
        });
        it("should return empty array when allowedServers is empty array", () => {
            const server1 = createMockServer("server1", [createMockTool("tool1")]);
            const server2 = createMockServer("server2", [createMockTool("tool2")]);
            const mockHub = createMockMcpHub([server1, server2]);
            const result = getMcpServerTools(mockHub, []);
            expect(result).toEqual([]);
        });
        it("should ignore server names in allowedServers not found in hub", () => {
            const server1 = createMockServer("server1", [createMockTool("tool1")]);
            const mockHub = createMockMcpHub([server1]);
            const result = getMcpServerTools(mockHub, ["server1", "nonexistent-server"]);
            expect(result).toHaveLength(1);
            expect(getFunction(result[0]).name).toBe("mcp--server1--tool1");
        });
    });
});
//# sourceMappingURL=mcp_server.spec.js.map