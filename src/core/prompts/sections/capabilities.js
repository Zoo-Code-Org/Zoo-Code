/**
 * Builds the CAPABILITIES section of the system prompt.
 *
 * Every capability claim is now a fragment emitted only when its tool is in the
 * request's effective tool policy (the single source of truth shared by prompt
 * generation, API tool construction, runtime validation, and preview). This
 * keeps the prose consistent with what the model can actually call for the mode.
 *
 * The file-tree paragraph is stated once as a fact in SYSTEM INFORMATION; the
 * `list_files` *guidance* lives here and is gated on the tool being present.
 *
 * @param policy The request's effective tool policy.
 */
export function getCapabilitiesSection(policy) {
    const tools = policy.tools;
    const hasEditTool = tools.has("write_to_file") || tools.has("apply_diff") || tools.has("edit");
    const clauses = [];
    if (tools.has("execute_command")) {
        clauses.push("execute CLI commands on the user's computer");
    }
    if (tools.has("list_files")) {
        clauses.push("list files");
    }
    if (tools.has("codebase_search")) {
        clauses.push("semantically search the codebase");
    }
    if (tools.has("search_files")) {
        clauses.push("regex search");
    }
    if (tools.has("read_file")) {
        clauses.push("read files");
    }
    if (hasEditTool) {
        clauses.push("write and edit files");
    }
    // The catalog clause is the only always-present sentence; when there are no
    // per-tool clauses (e.g. a control-tool-only mode) we fall back to a sentence
    // that warns the model it may only call provided tools.
    const capabilitySentence = clauses.length > 0
        ? `You have access to tools that let you ${clauses.join(", ")}.`
        : "You have access to a limited set of tools for this mode; only the tools you are provided may be called.";
    // The edit-restriction suffix binds to the capability sentence (not the last
    // emitted bullet) so its position is deterministic regardless of which
    // optional bullets follow.
    const editRestrictionSuffix = hasEditTool && policy.editRestriction
        ? ` (in this mode only files matching '${policy.editRestriction.fileRegex}' can be edited${policy.editRestriction.description ? ` — ${policy.editRestriction.description}` : ""})`
        : "";
    let body = `${capabilitySentence}${editRestrictionSuffix}\n`;
    // `list_files` guidance only — the file-tree *fact* is stated once in
    // SYSTEM INFORMATION (and carries the cwd there).
    if (tools.has("list_files")) {
        body += `- Use list_files to explore directories, including outside the workspace; you can use the list_files tool recursively for nested structure or top-level only for generic directories.\n`;
    }
    if (tools.has("execute_command")) {
        body += `- You can use the execute_command tool to run commands on the user's computer; provide a clear explanation of each command. Commands run in a new terminal instance and may continue in the background while you proceed.\n`;
    }
    // MCP bullet — only when MCP is effectively available (group + enabled tools/resources).
    if (policy.hasMcpGroup && (policy.hasMcpTools || policy.hasMcpResources)) {
        body += `- MCP servers may provide additional tools or resources available to this mode.\n`;
    }
    body = body.replace(/\n$/, "");
    return `====

CAPABILITIES

${body}`;
}
//# sourceMappingURL=capabilities.js.map