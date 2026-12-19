import { buildMcpToolName, toolNamesMatch } from "../../../../utils/mcp-name";
import { normalizeToolSchema } from "../../../../utils/json-schema";
/** The enabled catalog uses hub project priority and first-wins canonical names. */
export function getMcpToolCatalog(mcpHub, allowedServers) {
    const entries = new Map();
    for (const server of mcpHub?.getServers() ?? []) {
        if (allowedServers && !allowedServers.includes(server.name))
            continue;
        for (const tool of server.tools ?? []) {
            if (tool.enabledForPrompt === false)
                continue;
            const name = buildMcpToolName(server.name, tool.name);
            if (!entries.has(name))
                entries.set(name, { name, serverName: server.name, tool });
        }
    }
    return [...entries.values()];
}
/** Build definitions from the same catalog used to resolve truncated names. */
export function getMcpServerTools(mcpHub, allowedServers) {
    return getMcpToolCatalog(mcpHub, allowedServers).map(({ name, tool }) => {
        const originalSchema = tool.inputSchema;
        const parameters = originalSchema
            ? normalizeToolSchema(originalSchema)
            : { type: "object", additionalProperties: false };
        return {
            type: "function",
            function: { name, description: tool.description, parameters: parameters },
        };
    });
}
/** Exact names win. An altered separator is accepted only when its match is unique. */
export function resolveMcpToolFromCatalog(catalog, name) {
    const exact = catalog.find((entry) => entry.name === name);
    if (exact)
        return exact;
    const aliases = catalog.filter((entry) => toolNamesMatch(entry.name, name));
    return aliases.length === 1 ? aliases[0] : undefined;
}
//# sourceMappingURL=mcp_server.js.map