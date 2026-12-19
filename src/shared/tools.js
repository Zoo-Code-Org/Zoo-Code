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
];
// Define available tool groups.
export const TOOL_GROUPS = {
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
        ],
        alwaysAvailable: true,
    },
};
// Tools that are always available to all modes.
export const ALWAYS_AVAILABLE_TOOLS = [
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
    "load_tools",
];
/**
 * Specialized built-in tools deferred behind `load_tools` until requested or
 * referenced in task history (except when a model explicitly includes them
 * via `modelInfo.includedTools`). Tools needed for common delegation paths stay
 * eager to avoid an extra model turn.
 */
export const DEFERRED_BUILTIN_TOOL_CATALOG = [
    {
        name: "render_widget",
        summary: "Render an interactive inline HTML/CSS/SVG chart, diagram, or UI widget in chat.",
        keywords: ["widget", "render", "html", "svg", "chart", "diagram", "visual", "ui", "table"],
    },
    {
        name: "schedule",
        summary: "Create, list, or cancel one-shot timers or recurring cron schedules.",
        keywords: ["schedule", "cron", "timer", "delay", "recurring", "automation"],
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
];
export const DEFERRED_BUILTIN_TOOLS = new Set(DEFERRED_BUILTIN_TOOL_CATALOG.map((entry) => entry.name));
/**
 * Deferred tools that stay hidden from the initial tool list even when a model
 * profile explicitly includes them. Duplicate edit implementations belong
 * behind `load_tools` to keep the model's tool choice unambiguous.
 */
export const FORCE_DEFERRED_BUILTIN_TOOL_NAMES = new Set(["edit", "edit_file", "search_replace"]);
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
export const TOOL_ALIASES = {
    write_file: "write_to_file",
    search_and_replace: "edit",
};
//# sourceMappingURL=tools.js.map