import { parseJSON } from "partial-json";
import { toolNames } from "@roo-code/types";
import { toolParamNames, } from "../../shared/tools";
import { resolveToolAlias } from "../prompts/tools/filter-tools-for-mode";
import { MCP_TOOL_PREFIX, MCP_TOOL_SEPARATOR, parseMcpToolName, normalizeMcpToolName } from "../../utils/mcp-name";
/**
 * Parser for native tool calls (OpenAI-style function calling).
 * Converts native tool call format to ToolUse format for compatibility
 * with existing tool execution infrastructure.
 *
 * For tools with refactored parsers (e.g., read_file), this parser provides
 * typed arguments via nativeArgs. Tool-specific handlers should consume
 * nativeArgs directly rather than relying on synthesized legacy params.
 *
 * This class also handles raw tool call chunk processing, converting
 * provider-level raw chunks into start/delta/end events.
 */
export class NativeToolCallParser {
    // Streaming state management for argument accumulation (keyed by compound id+name)
    // Using compound key to distinguish different tools that may share the same backend id
    // Note: name is string to accommodate dynamic MCP tools (mcp--serverName--toolName)
    static streamingToolCallsByScope = new WeakMap();
    /**
     * Generate a compound key from id and name for streaming tool call tracking.
     *
     * The encoding is injective: the delimiter is escaped inside each segment, so distinct
     * (id, name) pairs — e.g. ("a::b", "c") and ("a", "b::c") — never share a key.
     */
    static makeStreamingKey(id, name) {
        // Escape the escape character first, then every colon: a segment can then never
        // contain a raw colon (let alone the :: delimiter), and a trailing escaped
        // backslash cannot fuse with the delimiter to forge a new escape pair.
        const encode = (value) => value.split("\\").join("\\\\").split(":").join("\\:");
        return `${encode(id)}::${encode(name)}`;
    }
    // Raw chunk tracking state (keyed by index from one API stream)
    static rawChunkTrackersByScope = new WeakMap();
    static createScope() {
        return {};
    }
    static getStreamingToolCalls(scope) {
        let streamingToolCalls = this.streamingToolCallsByScope.get(scope);
        if (!streamingToolCalls) {
            streamingToolCalls = new Map();
            this.streamingToolCallsByScope.set(scope, streamingToolCalls);
        }
        return streamingToolCalls;
    }
    static getRawChunkTracker(scope) {
        let rawChunkTracker = this.rawChunkTrackersByScope.get(scope);
        if (!rawChunkTracker) {
            rawChunkTracker = new Map();
            this.rawChunkTrackersByScope.set(scope, rawChunkTracker);
        }
        return rawChunkTracker;
    }
    static coerceOptionalBoolean(value) {
        if (typeof value === "boolean") {
            return value;
        }
        if (typeof value === "string") {
            const lower = value.trim().toLowerCase();
            if (lower === "true") {
                return true;
            }
            if (lower === "false") {
                return false;
            }
        }
        return undefined;
    }
    /**
     * Process a raw tool call chunk from the API stream.
     * Handles tracking, buffering, and emits start/delta/end events.
     *
     * This is the entry point for providers that emit tool_call_partial chunks.
     * Returns an array of events to be processed by the consumer.
     */
    static processRawChunk(chunk, scope) {
        const events = [];
        const { index, id, name, arguments: args } = chunk;
        const rawChunkTracker = this.getRawChunkTracker(scope);
        let tracked = rawChunkTracker.get(index);
        // Create the tracker on first sight of this index, independent of whether
        // an id has arrived yet. Keying the lifecycle by index (not id) ensures any
        // `arguments` that stream before the id is known are buffered rather than dropped.
        if (!tracked) {
            tracked = {
                id,
                name: name || "",
                nameSeen: name !== undefined,
                hasStarted: false,
                deltaBuffer: [],
            };
            rawChunkTracker.set(index, tracked);
        }
        // Record id and name as they arrive (they may come in separate chunks).
        if (id) {
            tracked.id = id;
        }
        // Lock the name once the tool call has started: the end events and the
        // consumer's compound keys use the start name, so a later chunk carrying a
        // different name must not rekey the tracked entry and orphan its state.
        if (name !== undefined && !tracked.hasStarted) {
            tracked.name = name;
            tracked.nameSeen = true;
        }
        // Emit start event only once both id and name are known. Using a local
        // non-null id keeps emitted events typed as id: string.
        if (!tracked.hasStarted && tracked.id && tracked.nameSeen) {
            const startedId = tracked.id;
            events.push({
                type: "tool_call_start",
                id: startedId,
                name: tracked.name,
            });
            tracked.hasStarted = true;
            // Flush buffered deltas accumulated during the pre-start window.
            for (const bufferedDelta of tracked.deltaBuffer) {
                events.push({
                    type: "tool_call_delta",
                    id: startedId,
                    name: tracked.name,
                    delta: bufferedDelta,
                });
            }
            tracked.deltaBuffer = [];
        }
        // Emit delta event for argument chunks, buffering until start is emitted.
        if (args) {
            if (tracked.hasStarted && tracked.id) {
                events.push({
                    type: "tool_call_delta",
                    id: tracked.id,
                    name: tracked.name,
                    delta: args,
                });
            }
            else {
                tracked.deltaBuffer.push(args);
            }
        }
        return events;
    }
    /**
     * Finalize any remaining tool calls that weren't explicitly ended.
     * Should be called at the end of stream processing.
     */
    static finalizeRawChunks(scope) {
        const events = [];
        const rawChunkTracker = this.rawChunkTrackersByScope.get(scope);
        if (rawChunkTracker) {
            for (const [, tracked] of rawChunkTracker.entries()) {
                if (tracked.hasStarted && tracked.id) {
                    events.push({
                        type: "tool_call_end",
                        id: tracked.id,
                        name: tracked.name,
                    });
                }
            }
        }
        this.rawChunkTrackersByScope.delete(scope);
        return events;
    }
    /**
     * Clear all raw chunk tracking state.
     * Should be called when a new API request starts.
     */
    static clearRawChunkState(scope) {
        this.rawChunkTrackersByScope.delete(scope);
    }
    /**
     * Start streaming a new tool call.
     * Initializes tracking for incremental argument parsing.
     * Accepts string to support both ToolName and dynamic MCP tools (mcp--serverName--toolName).
     */
    static startStreamingToolCall(id, name, scope) {
        const key = this.makeStreamingKey(id, name);
        this.getStreamingToolCalls(scope).set(key, {
            id,
            name,
            argumentsAccumulator: "",
            nextPartialParseLength: 64 * 1024,
        });
    }
    /**
     * Clear all streaming tool call state.
     * Should be called when a new API request starts to prevent memory leaks
     * from interrupted streams.
     */
    static clearAllStreamingToolCalls(scope) {
        this.streamingToolCallsByScope.delete(scope);
    }
    /**
     * Check if there are any active streaming tool calls.
     * Useful for debugging and testing.
     */
    static hasActiveStreamingToolCalls(scope) {
        return (this.streamingToolCallsByScope.get(scope)?.size ?? 0) > 0;
    }
    /**
     * Get the name of a streaming tool call by its compound key (id + name).
     * Returns undefined if the tool call is not found.
     */
    static getStreamingToolName(key, scope) {
        return this.streamingToolCallsByScope.get(scope)?.get(key)?.name;
    }
    /**
     * Get a streaming tool call entry by its id (legacy lookup for backward compatibility).
     * Returns the first matching entry if multiple tools share the same id.
     * @deprecated Use getStreamingToolName with compound key instead.
     */
    static getStreamingToolCallById(id, scope) {
        const streamingToolCalls = this.streamingToolCallsByScope.get(scope);
        if (!streamingToolCalls) {
            return null;
        }
        for (const entry of streamingToolCalls.values()) {
            if (entry.id === id) {
                return entry;
            }
        }
        return null;
    }
    /**
     * Process a chunk of JSON arguments for a streaming tool call.
     * Uses partial-json-parser to extract values from incomplete JSON immediately.
     * Returns a partial ToolUse with currently parsed parameters.
     */
    static processStreamingChunk(key, chunk, scope) {
        const toolCall = this.streamingToolCallsByScope.get(scope)?.get(key);
        if (!toolCall) {
            return null;
        }
        // Accumulate the JSON string
        toolCall.argumentsAccumulator += chunk;
        // For dynamic MCP tools, we don't return partial updates - wait for final
        const mcpPrefix = MCP_TOOL_PREFIX + MCP_TOOL_SEPARATOR;
        if (toolCall.name.startsWith(mcpPrefix)) {
            return null;
        }
        // Re-parsing the entire JSON value for every streamed fragment becomes
        // quadratic for large write_to_file arguments. Keep small tool calls fully
        // responsive, then update the preview at exponentially spaced sizes.
        const length = toolCall.argumentsAccumulator.length;
        if (length > 32 * 1024 && length < toolCall.nextPartialParseLength) {
            return null;
        }
        if (length >= toolCall.nextPartialParseLength) {
            toolCall.nextPartialParseLength = length * 2;
        }
        // Parse whatever we can from the incomplete JSON!
        // partial-json-parser extracts partial values (strings, arrays, objects) immediately
        try {
            const partialArgs = parseJSON(toolCall.argumentsAccumulator);
            // Resolve tool alias to canonical name
            const resolvedName = resolveToolAlias(toolCall.name);
            // Preserve original name if it differs from resolved (i.e., it was an alias)
            const originalName = toolCall.name !== resolvedName ? toolCall.name : undefined;
            // Create partial ToolUse with extracted values
            return this.createPartialToolUse(toolCall.id, resolvedName, partialArgs || {}, true, // partial
            originalName);
        }
        catch {
            // Even partial-json-parser can fail on severely malformed JSON
            // Return null and wait for next chunk
            return null;
        }
    }
    /**
     * Finalize a streaming tool call.
     * Parses the complete JSON and returns the final ToolUse or McpToolUse.
     */
    static finalizeStreamingToolCall(key, scope) {
        const streamingToolCalls = this.streamingToolCallsByScope.get(scope);
        if (!streamingToolCalls) {
            return null;
        }
        const toolCall = streamingToolCalls.get(key);
        if (!toolCall) {
            return null;
        }
        // Parse the complete accumulated JSON
        // Cast to any for the name since parseToolCall handles both ToolName and dynamic MCP tools
        const finalToolUse = this.parseToolCall({
            id: toolCall.id,
            name: toolCall.name,
            arguments: toolCall.argumentsAccumulator,
        });
        // Clean up streaming state
        streamingToolCalls.delete(key);
        // Stryker disable next-line ConditionalExpression: the guard and delete are both GC-only; observability is equivalent to the CallExpression rationale below.
        if (streamingToolCalls.size === 0) {
            // Stryker disable next-line CallExpression: deleting an empty WeakMap value is only observable as GC eligibility.
            this.streamingToolCallsByScope.delete(scope);
        }
        return finalToolUse;
    }
    static coerceOptionalNumber(value) {
        if (typeof value === "number" && Number.isFinite(value)) {
            return value;
        }
        if (typeof value === "string") {
            const n = Number(value);
            if (Number.isFinite(n)) {
                return n;
            }
        }
        return undefined;
    }
    /**
     * Convert raw file entries from API (with line_ranges) to FileEntry objects
     * (with lineRanges). Handles multiple formats for backward compatibility:
     *
     * New tuple format: { path: string, line_ranges: [[1, 50], [100, 150]] }
     * Object format: { path: string, line_ranges: [{ start: 1, end: 50 }] }
     * Legacy string format: { path: string, line_ranges: ["1-50"] }
     *
     * Returns: { path: string, lineRanges: [{ start: 1, end: 50 }] }
     */
    static convertFileEntries(files) {
        return files.map((file) => {
            const f = file;
            const entry = { path: f.path };
            if (f.line_ranges && Array.isArray(f.line_ranges)) {
                entry.lineRanges = f.line_ranges
                    .map((range) => {
                    // Handle tuple format: [start, end]
                    if (Array.isArray(range) && range.length >= 2) {
                        return { start: Number(range[0]), end: Number(range[1]) };
                    }
                    // Handle object format: { start: number, end: number }
                    if (typeof range === "object" && range !== null && "start" in range && "end" in range) {
                        const r = range;
                        return { start: Number(r.start), end: Number(r.end) };
                    }
                    // Handle legacy string format: "1-50"
                    if (typeof range === "string") {
                        const match = range.match(/^(\d+)-(\d+)$/);
                        if (match) {
                            return { start: parseInt(match[1], 10), end: parseInt(match[2], 10) };
                        }
                    }
                    return null;
                })
                    .filter((r) => r !== null);
            }
            return entry;
        });
    }
    /**
     * Create a partial ToolUse from currently parsed arguments.
     * Used during streaming to show progress.
     * @param originalName - The original tool name as called by the model (if different from canonical name)
     */
    static createPartialToolUse(_id, name, partialArgs, partial, originalName) {
        // Build stringified params for display/partial-progress UI.
        // NOTE: For streaming partial updates, we MUST populate params even for complex types
        // because tool.handlePartial() methods rely on params to show UI updates.
        const params = {};
        for (const [key, value] of Object.entries(partialArgs)) {
            if (toolParamNames.includes(key)) {
                params[key] = typeof value === "string" ? value : JSON.stringify(value);
            }
        }
        // Build partial nativeArgs based on what we have so far
        let nativeArgs = undefined;
        // Track if legacy format was used (for telemetry)
        let usedLegacyFormat = false;
        switch (name) {
            case "read_file":
                // Check for legacy format first: { files: [...] }
                // Handle both array and stringified array (some models double-stringify)
                if (partialArgs.files !== undefined) {
                    let filesArray = null;
                    if (Array.isArray(partialArgs.files)) {
                        filesArray = partialArgs.files;
                    }
                    else if (typeof partialArgs.files === "string") {
                        // Handle double-stringified case: files is a string containing JSON array
                        try {
                            const parsed = JSON.parse(partialArgs.files);
                            if (Array.isArray(parsed)) {
                                filesArray = parsed;
                            }
                        }
                        catch {
                            // Not valid JSON, ignore
                        }
                    }
                    if (filesArray && filesArray.length > 0) {
                        usedLegacyFormat = true;
                        nativeArgs = {
                            files: this.convertFileEntries(filesArray),
                            _legacyFormat: true,
                        };
                    }
                }
                // New format: { path: "...", mode: "..." }
                if (!nativeArgs && partialArgs.path !== undefined) {
                    nativeArgs = {
                        path: partialArgs.path,
                        mode: partialArgs.mode,
                        offset: this.coerceOptionalNumber(partialArgs.offset),
                        limit: this.coerceOptionalNumber(partialArgs.limit),
                        indentation: partialArgs.indentation && typeof partialArgs.indentation === "object"
                            ? {
                                anchor_line: this.coerceOptionalNumber(partialArgs.indentation.anchor_line),
                                max_levels: this.coerceOptionalNumber(partialArgs.indentation.max_levels),
                                max_lines: this.coerceOptionalNumber(partialArgs.indentation.max_lines),
                                include_siblings: this.coerceOptionalBoolean(partialArgs.indentation.include_siblings),
                                include_header: this.coerceOptionalBoolean(partialArgs.indentation.include_header),
                            }
                            : undefined,
                    };
                }
                break;
            case "attempt_completion":
                if (partialArgs.result) {
                    nativeArgs = { result: partialArgs.result };
                }
                break;
            case "execute_command":
                if (partialArgs.command) {
                    nativeArgs = {
                        command: partialArgs.command,
                        cwd: partialArgs.cwd,
                        timeout: partialArgs.timeout,
                    };
                }
                break;
            case "write_to_file":
                if (partialArgs.path || partialArgs.content) {
                    nativeArgs = {
                        path: partialArgs.path,
                        content: partialArgs.content,
                    };
                }
                break;
            case "ask_followup_question":
                if (partialArgs.question !== undefined ||
                    partialArgs.follow_up !== undefined ||
                    partialArgs.questions !== undefined) {
                    nativeArgs = {
                        question: partialArgs.question,
                        follow_up: Array.isArray(partialArgs.follow_up) ? partialArgs.follow_up : undefined,
                        multi_select: this.coerceOptionalBoolean(partialArgs.multi_select),
                        questions: Array.isArray(partialArgs.questions) ? partialArgs.questions : undefined,
                    };
                }
                break;
            case "apply_diff":
                if (partialArgs.path !== undefined || partialArgs.diff !== undefined) {
                    nativeArgs = {
                        path: partialArgs.path,
                        diff: partialArgs.diff,
                    };
                }
                break;
            case "codebase_search":
                if (partialArgs.query !== undefined) {
                    nativeArgs = {
                        query: partialArgs.query,
                        path: partialArgs.path,
                    };
                }
                break;
            case "generate_image":
                if (partialArgs.prompt !== undefined || partialArgs.path !== undefined) {
                    nativeArgs = {
                        prompt: partialArgs.prompt,
                        path: partialArgs.path,
                        image: partialArgs.image,
                    };
                }
                break;
            case "browser_action":
                if (partialArgs.action !== undefined) {
                    nativeArgs = {
                        action: partialArgs.action,
                        url: partialArgs.url,
                        coordinate: partialArgs.coordinate,
                        text: partialArgs.text,
                    };
                }
                break;
            case "run_slash_command":
                if (partialArgs.command !== undefined) {
                    nativeArgs = {
                        command: partialArgs.command,
                        args: partialArgs.args,
                    };
                }
                break;
            case "skill":
                if (partialArgs.skill !== undefined) {
                    nativeArgs = {
                        skill: partialArgs.skill,
                        args: partialArgs.args,
                    };
                }
                break;
            case "search_files":
                if (partialArgs.path !== undefined || partialArgs.regex !== undefined) {
                    nativeArgs = {
                        path: partialArgs.path,
                        regex: partialArgs.regex,
                        file_pattern: partialArgs.file_pattern,
                    };
                }
                break;
            case "switch_mode":
                if (partialArgs.mode_slug !== undefined || partialArgs.reason !== undefined) {
                    nativeArgs = {
                        mode_slug: partialArgs.mode_slug,
                        reason: partialArgs.reason,
                    };
                }
                break;
            case "update_todo_list":
                if (partialArgs.todos !== undefined) {
                    nativeArgs = {
                        todos: partialArgs.todos,
                    };
                }
                break;
            case "use_mcp_tool":
                if (partialArgs.server_name !== undefined || partialArgs.tool_name !== undefined) {
                    nativeArgs = {
                        server_name: partialArgs.server_name,
                        tool_name: partialArgs.tool_name,
                        arguments: partialArgs.arguments,
                    };
                }
                break;
            case "mcp_load":
                if (partialArgs.query !== undefined) {
                    nativeArgs = { query: partialArgs.query };
                }
                break;
            case "load_tools":
                if (partialArgs.names !== undefined || partialArgs.query !== undefined) {
                    nativeArgs = {
                        names: partialArgs.names,
                        query: partialArgs.query,
                    };
                }
                break;
            case "apply_patch":
                if (partialArgs.patch !== undefined) {
                    nativeArgs = {
                        patch: partialArgs.patch,
                    };
                }
                break;
            case "search_replace":
                if (partialArgs.file_path !== undefined ||
                    partialArgs.old_string !== undefined ||
                    partialArgs.new_string !== undefined) {
                    nativeArgs = {
                        file_path: partialArgs.file_path,
                        old_string: partialArgs.old_string,
                        new_string: partialArgs.new_string,
                    };
                }
                break;
            case "edit":
            case "search_and_replace":
                if (partialArgs.file_path !== undefined ||
                    partialArgs.old_string !== undefined ||
                    partialArgs.new_string !== undefined) {
                    nativeArgs = {
                        file_path: partialArgs.file_path,
                        old_string: partialArgs.old_string,
                        new_string: partialArgs.new_string,
                        replace_all: this.coerceOptionalBoolean(partialArgs.replace_all),
                    };
                }
                break;
            case "edit_file":
                if (partialArgs.file_path !== undefined ||
                    partialArgs.old_string !== undefined ||
                    partialArgs.new_string !== undefined) {
                    nativeArgs = {
                        file_path: partialArgs.file_path,
                        old_string: partialArgs.old_string,
                        new_string: partialArgs.new_string,
                        expected_replacements: partialArgs.expected_replacements,
                    };
                }
                break;
            case "list_files":
                if (partialArgs.path !== undefined) {
                    nativeArgs = {
                        path: partialArgs.path,
                        recursive: this.coerceOptionalBoolean(partialArgs.recursive),
                    };
                }
                break;
            case "new_task":
                if (partialArgs.mode !== undefined || partialArgs.message !== undefined) {
                    nativeArgs = {
                        mode: partialArgs.mode,
                        message: partialArgs.message,
                        todos: partialArgs.todos,
                    };
                }
                break;
            case "run_subagents":
                if (partialArgs.tasks !== undefined || partialArgs.max_turns !== undefined) {
                    nativeArgs = {
                        tasks: Array.isArray(partialArgs.tasks) ? partialArgs.tasks : undefined,
                        max_turns: partialArgs.max_turns,
                    };
                }
                break;
            case "message_subagent":
                if (partialArgs.subagent_id !== undefined || partialArgs.message !== undefined) {
                    nativeArgs = {
                        subagent_id: partialArgs.subagent_id,
                        message: partialArgs.message,
                        max_turns: partialArgs.max_turns,
                    };
                }
                break;
            case "manage_subagent_worktree":
                if (partialArgs.subagent_id !== undefined || partialArgs.action !== undefined) {
                    nativeArgs = {
                        subagent_id: partialArgs.subagent_id,
                        action: partialArgs.action,
                    };
                }
                break;
            case "fetch_url":
                if (partialArgs.url !== undefined) {
                    nativeArgs = {
                        url: partialArgs.url,
                        max_chars: partialArgs.max_chars,
                        raw: this.coerceOptionalBoolean(partialArgs.raw),
                    };
                }
                break;
            case "web_search":
                if (partialArgs.query !== undefined) {
                    nativeArgs = {
                        query: partialArgs.query,
                        max_results: partialArgs.max_results,
                    };
                }
                break;
            case "get_diagnostics":
                nativeArgs = {
                    path: partialArgs.path,
                    severity: partialArgs.severity,
                };
                break;
            case "code_navigation":
                if (partialArgs.action !== undefined) {
                    nativeArgs = {
                        action: partialArgs.action,
                        path: partialArgs.path,
                        line: partialArgs.line,
                        character: partialArgs.character,
                        query: partialArgs.query,
                    };
                }
                break;
            case "present_plan":
                if (partialArgs.title !== undefined || partialArgs.plan !== undefined) {
                    nativeArgs = {
                        title: partialArgs.title,
                        plan: partialArgs.plan,
                        target_mode: partialArgs.target_mode,
                    };
                }
                break;
            case "render_widget":
                if (partialArgs.title !== undefined || partialArgs.html !== undefined) {
                    nativeArgs = {
                        title: partialArgs.title,
                        html: partialArgs.html,
                        height: partialArgs.height,
                    };
                }
                break;
            case "memory_save":
                if (partialArgs.action !== undefined) {
                    nativeArgs = {
                        action: partialArgs.action,
                        category: partialArgs.category,
                        content: partialArgs.content,
                    };
                }
                break;
            case "start_background_command":
                if (partialArgs.command !== undefined) {
                    nativeArgs = {
                        command: partialArgs.command,
                        cwd: partialArgs.cwd,
                    };
                }
                break;
            case "read_background_output":
                if (partialArgs.process_id !== undefined) {
                    nativeArgs = {
                        process_id: partialArgs.process_id,
                        offset: partialArgs.offset,
                    };
                }
                break;
            case "stop_background_command":
                if (partialArgs.process_id !== undefined) {
                    nativeArgs = {
                        process_id: partialArgs.process_id,
                    };
                }
                break;
            case "schedule":
                if (partialArgs.action !== undefined) {
                    nativeArgs = {
                        action: partialArgs.action,
                        prompt: partialArgs.prompt,
                        delay_seconds: partialArgs.delay_seconds,
                        cron_expression: partialArgs.cron_expression,
                        max_iterations: partialArgs.max_iterations,
                        schedule_id: partialArgs.schedule_id,
                    };
                }
                break;
            default:
                break;
        }
        const result = {
            type: "tool_use",
            name,
            params,
            partial,
            nativeArgs,
        };
        // Preserve original name for API history when an alias was used
        if (originalName) {
            result.originalName = originalName;
        }
        // Track legacy format usage for telemetry
        if (usedLegacyFormat) {
            result.usedLegacyFormat = true;
        }
        return result;
    }
    /**
     * Convert a native tool call chunk to a ToolUse object.
     *
     * @param toolCall - The native tool call from the API stream
     * @returns A properly typed ToolUse object
     */
    static parseToolCall(toolCall) {
        // Check if this is a dynamic MCP tool (mcp--serverName--toolName)
        // Also handle models that output underscores instead of hyphens (mcp__serverName__toolName)
        const mcpPrefix = MCP_TOOL_PREFIX + MCP_TOOL_SEPARATOR;
        if (typeof toolCall.name === "string") {
            // Normalize the tool name to handle models that output underscores instead of hyphens
            const normalizedName = normalizeMcpToolName(toolCall.name);
            if (normalizedName.startsWith(mcpPrefix)) {
                // Pass the original tool call but with normalized name for parsing
                return this.parseDynamicMcpTool({ ...toolCall, name: normalizedName });
            }
        }
        // Resolve tool alias to canonical name
        const resolvedName = resolveToolAlias(toolCall.name);
        // Validate tool name (after alias resolution).
        const isInternalSubagentTool = resolvedName === "subagent_board";
        if (!isInternalSubagentTool && !toolNames.includes(resolvedName)) {
            console.error(`Invalid tool name: ${toolCall.name} (resolved: ${resolvedName})`);
            console.error(`Valid tool names:`, toolNames);
            return null;
        }
        try {
            // Parse the arguments JSON string
            const args = toolCall.arguments === "" ? {} : JSON.parse(toolCall.arguments);
            // Build stringified params for display/logging.
            // Tool execution MUST use nativeArgs (typed) and does not support legacy fallbacks.
            const params = {};
            for (const [key, value] of Object.entries(args)) {
                // Validate parameter name
                if (!isInternalSubagentTool && !toolParamNames.includes(key)) {
                    console.warn(`Unknown parameter '${key}' for tool '${resolvedName}'`);
                    console.warn(`Valid param names:`, toolParamNames);
                    continue;
                }
                // Convert to string for legacy params format
                const stringValue = typeof value === "string" ? value : JSON.stringify(value);
                params[key] = stringValue;
            }
            // Build typed nativeArgs for tool execution.
            // Each case validates the minimum required parameters and constructs a properly typed
            // nativeArgs object. If validation fails, we treat the tool call as invalid and fail fast.
            let nativeArgs = undefined;
            // Track if legacy format was used (for telemetry)
            let usedLegacyFormat = false;
            switch (resolvedName) {
                case "read_file":
                    // Check for legacy format first: { files: [...] }
                    // Handle both array and stringified array (some models double-stringify)
                    if (args.files !== undefined) {
                        let filesArray = null;
                        if (Array.isArray(args.files)) {
                            filesArray = args.files;
                        }
                        else if (typeof args.files === "string") {
                            // Handle double-stringified case: files is a string containing JSON array
                            try {
                                const parsed = JSON.parse(args.files);
                                if (Array.isArray(parsed)) {
                                    filesArray = parsed;
                                }
                            }
                            catch {
                                // Not valid JSON, ignore
                            }
                        }
                        if (filesArray && filesArray.length > 0) {
                            usedLegacyFormat = true;
                            nativeArgs = {
                                files: this.convertFileEntries(filesArray),
                                _legacyFormat: true,
                            };
                        }
                    }
                    // New format: { path: "...", mode: "..." }
                    if (!nativeArgs && args.path !== undefined) {
                        nativeArgs = {
                            path: args.path,
                            mode: args.mode,
                            offset: this.coerceOptionalNumber(args.offset),
                            limit: this.coerceOptionalNumber(args.limit),
                            indentation: args.indentation && typeof args.indentation === "object"
                                ? {
                                    anchor_line: this.coerceOptionalNumber(args.indentation.anchor_line),
                                    max_levels: this.coerceOptionalNumber(args.indentation.max_levels),
                                    max_lines: this.coerceOptionalNumber(args.indentation.max_lines),
                                    include_siblings: this.coerceOptionalBoolean(args.indentation.include_siblings),
                                    include_header: this.coerceOptionalBoolean(args.indentation.include_header),
                                }
                                : undefined,
                        };
                    }
                    break;
                case "attempt_completion":
                    if (args.result) {
                        nativeArgs = { result: args.result };
                    }
                    break;
                case "execute_command":
                    if (args.command) {
                        nativeArgs = {
                            command: args.command,
                            cwd: args.cwd,
                            timeout: args.timeout,
                        };
                    }
                    break;
                case "apply_diff":
                    if (args.path !== undefined && args.diff !== undefined) {
                        nativeArgs = {
                            path: args.path,
                            diff: args.diff,
                        };
                    }
                    break;
                case "edit":
                case "search_and_replace":
                    if (args.file_path !== undefined &&
                        args.old_string !== undefined &&
                        args.new_string !== undefined) {
                        nativeArgs = {
                            file_path: args.file_path,
                            old_string: args.old_string,
                            new_string: args.new_string,
                            replace_all: this.coerceOptionalBoolean(args.replace_all),
                        };
                    }
                    break;
                case "ask_followup_question":
                    // Require a question and a present follow_up (or non-empty questions).
                    // When follow_up is present-but-not-an-array, forward the raw value so
                    // the tool emits a precise validation error.
                    if ((args.question !== undefined && args.follow_up !== undefined) ||
                        (Array.isArray(args.questions) && args.questions.length > 0)) {
                        const multiSelect = this.coerceOptionalBoolean(args.multi_select);
                        nativeArgs = {
                            question: args.question ?? "",
                            follow_up: args.follow_up,
                            ...(multiSelect !== undefined ? { multi_select: multiSelect } : {}),
                            ...(Array.isArray(args.questions) ? { questions: args.questions } : {}),
                        };
                    }
                    break;
                case "codebase_search":
                    if (args.query !== undefined) {
                        nativeArgs = {
                            query: args.query,
                            path: args.path,
                        };
                    }
                    break;
                case "generate_image":
                    if (args.prompt !== undefined && args.path !== undefined) {
                        nativeArgs = {
                            prompt: args.prompt,
                            path: args.path,
                            image: args.image,
                        };
                    }
                    break;
                case "browser_action":
                    if (args.action !== undefined) {
                        nativeArgs = {
                            action: args.action,
                            url: args.url,
                            coordinate: args.coordinate,
                            text: args.text,
                        };
                    }
                    break;
                case "run_slash_command":
                    if (args.command !== undefined) {
                        nativeArgs = {
                            command: args.command,
                            args: args.args,
                        };
                    }
                    break;
                case "skill":
                    if (args.skill !== undefined) {
                        nativeArgs = {
                            skill: args.skill,
                            args: args.args,
                        };
                    }
                    break;
                case "search_files":
                    if (args.path !== undefined && args.regex !== undefined) {
                        nativeArgs = {
                            path: args.path,
                            regex: args.regex,
                            file_pattern: args.file_pattern,
                        };
                    }
                    break;
                case "switch_mode":
                    if (args.mode_slug !== undefined && args.reason !== undefined) {
                        nativeArgs = {
                            mode_slug: args.mode_slug,
                            reason: args.reason,
                        };
                    }
                    break;
                case "update_todo_list":
                    if (args.todos !== undefined) {
                        nativeArgs = {
                            todos: args.todos,
                        };
                    }
                    break;
                case "read_command_output":
                    if (args.artifact_id !== undefined) {
                        nativeArgs = {
                            artifact_id: args.artifact_id,
                            search: args.search,
                            offset: args.offset,
                            limit: args.limit,
                        };
                    }
                    break;
                case "write_to_file":
                    if (args.path !== undefined && args.content !== undefined) {
                        nativeArgs = {
                            path: args.path,
                            content: args.content,
                        };
                    }
                    break;
                case "use_mcp_tool":
                    if (args.server_name !== undefined && args.tool_name !== undefined) {
                        nativeArgs = {
                            server_name: args.server_name,
                            tool_name: args.tool_name,
                            arguments: args.arguments,
                        };
                    }
                    break;
                case "mcp_load":
                    if (args.query !== undefined) {
                        nativeArgs = { query: args.query };
                    }
                    break;
                case "load_tools":
                    if (args.names !== undefined || args.query !== undefined) {
                        nativeArgs = {
                            names: args.names ?? null,
                            query: args.query ?? null,
                        };
                    }
                    break;
                case "access_mcp_resource":
                    if (args.server_name !== undefined && args.uri !== undefined) {
                        nativeArgs = {
                            server_name: args.server_name,
                            uri: args.uri,
                        };
                    }
                    break;
                case "apply_patch":
                    if (args.patch !== undefined) {
                        nativeArgs = {
                            patch: args.patch,
                        };
                    }
                    break;
                case "search_replace":
                    if (args.file_path !== undefined &&
                        args.old_string !== undefined &&
                        args.new_string !== undefined) {
                        nativeArgs = {
                            file_path: args.file_path,
                            old_string: args.old_string,
                            new_string: args.new_string,
                        };
                    }
                    break;
                case "edit_file":
                    if (args.file_path !== undefined &&
                        args.old_string !== undefined &&
                        args.new_string !== undefined) {
                        nativeArgs = {
                            file_path: args.file_path,
                            old_string: args.old_string,
                            new_string: args.new_string,
                            expected_replacements: args.expected_replacements,
                        };
                    }
                    break;
                case "list_files":
                    if (args.path !== undefined) {
                        nativeArgs = {
                            path: args.path,
                            recursive: this.coerceOptionalBoolean(args.recursive),
                        };
                    }
                    break;
                case "new_task":
                    if (args.mode !== undefined && args.message !== undefined) {
                        nativeArgs = {
                            mode: args.mode,
                            message: args.message,
                            todos: args.todos,
                        };
                    }
                    break;
                case "run_subagents":
                    if (args.tasks !== undefined) {
                        nativeArgs = {
                            tasks: args.tasks,
                            max_turns: args.max_turns,
                        };
                    }
                    break;
                case "message_subagent":
                    if (args.subagent_id !== undefined && args.message !== undefined) {
                        nativeArgs = {
                            subagent_id: args.subagent_id,
                            message: args.message,
                            max_turns: args.max_turns ?? null,
                        };
                    }
                    break;
                case "manage_subagent_worktree":
                    if (args.subagent_id !== undefined && args.action !== undefined) {
                        nativeArgs = {
                            subagent_id: args.subagent_id,
                            action: args.action,
                        };
                    }
                    break;
                case "fetch_url":
                    if (args.url !== undefined) {
                        nativeArgs = {
                            url: args.url,
                            max_chars: args.max_chars ?? null,
                            raw: this.coerceOptionalBoolean(args.raw) ?? null,
                        };
                    }
                    break;
                case "web_search":
                    if (args.query !== undefined) {
                        nativeArgs = {
                            query: args.query,
                            max_results: args.max_results ?? null,
                        };
                    }
                    break;
                case "get_diagnostics":
                    nativeArgs = {
                        path: args.path ?? null,
                        severity: args.severity ?? null,
                    };
                    break;
                case "code_navigation":
                    if (args.action !== undefined) {
                        nativeArgs = {
                            action: args.action,
                            path: args.path ?? null,
                            line: args.line ?? null,
                            character: args.character ?? null,
                            query: args.query ?? null,
                        };
                    }
                    break;
                case "present_plan":
                    if (args.title !== undefined && args.plan !== undefined) {
                        nativeArgs = {
                            title: args.title,
                            plan: args.plan,
                            target_mode: args.target_mode ?? null,
                        };
                    }
                    break;
                case "render_widget":
                    if (args.title !== undefined && args.html !== undefined) {
                        nativeArgs = {
                            title: args.title,
                            html: args.html,
                            height: args.height ?? null,
                        };
                    }
                    break;
                case "memory_save":
                    if (args.action !== undefined) {
                        nativeArgs = {
                            action: args.action,
                            category: args.category ?? null,
                            content: args.content ?? null,
                        };
                    }
                    break;
                case "start_background_command":
                    if (args.command !== undefined) {
                        nativeArgs = {
                            command: args.command,
                            cwd: args.cwd ?? null,
                        };
                    }
                    break;
                case "read_background_output":
                    if (args.process_id !== undefined) {
                        nativeArgs = {
                            process_id: args.process_id,
                            offset: args.offset ?? null,
                        };
                    }
                    break;
                case "stop_background_command":
                    if (args.process_id !== undefined) {
                        nativeArgs = {
                            process_id: args.process_id,
                        };
                    }
                    break;
                case "schedule":
                    if (args.action !== undefined) {
                        nativeArgs = {
                            action: args.action,
                            prompt: args.prompt ?? null,
                            delay_seconds: args.delay_seconds ?? null,
                            cron_expression: args.cron_expression ?? null,
                            max_iterations: args.max_iterations ?? null,
                            schedule_id: args.schedule_id ?? null,
                        };
                    }
                    break;
                default:
                    if (isInternalSubagentTool) {
                        nativeArgs = {
                            action: args.action,
                            note: args.note ?? null,
                        };
                    }
                    break;
            }
            // Native-only: core tools must always have typed nativeArgs.
            // If we couldn't construct it, the model produced an invalid tool call payload.
            if (!nativeArgs) {
                throw new Error(`[NativeToolCallParser] Invalid arguments for tool '${resolvedName}'. ` +
                    `Native tool calls require a valid JSON payload matching the tool schema. ` +
                    `Received: ${JSON.stringify(args)}`);
            }
            const result = {
                type: "tool_use",
                name: resolvedName,
                params,
                partial: false, // Native tool calls are always complete when yielded
                nativeArgs,
            };
            // Preserve original name for API history when an alias was used
            if (toolCall.name !== resolvedName) {
                result.originalName = toolCall.name;
            }
            // Track legacy format usage for telemetry
            if (usedLegacyFormat) {
                result.usedLegacyFormat = true;
            }
            return result;
        }
        catch (error) {
            console.error(`Failed to parse tool call arguments: ${error instanceof Error ? error.message : String(error)}`);
            console.error(`Tool call: ${JSON.stringify(toolCall, null, 2)}`);
            return null;
        }
    }
    /**
     * Parse dynamic MCP tools (named mcp--serverName--toolName).
     * These are generated dynamically by getMcpServerTools() and are returned
     * as McpToolUse objects that preserve the original tool name.
     */
    static parseDynamicMcpTool(toolCall) {
        try {
            // Parse the arguments - these are the actual tool arguments passed directly
            const args = JSON.parse(toolCall.arguments || "{}");
            // Normalize the tool name to handle models that output underscores instead of hyphens
            // e.g., mcp__serverName__toolName -> mcp--serverName--toolName
            const normalizedName = normalizeMcpToolName(toolCall.name);
            // Extract server_name and tool_name from the tool name itself
            // Format: mcp--serverName--toolName (using -- separator)
            const parsed = parseMcpToolName(normalizedName);
            if (!parsed) {
                console.error(`Invalid dynamic MCP tool name format: ${toolCall.name} (normalized: ${normalizedName})`);
                return null;
            }
            const { serverName, toolName } = parsed;
            const result = {
                type: "mcp_tool_use",
                id: toolCall.id,
                // Keep the original tool name (e.g., "mcp--serverName--toolName") for API history
                name: toolCall.name,
                serverName,
                toolName,
                arguments: args,
                partial: false,
            };
            return result;
        }
        catch (error) {
            console.error(`Failed to parse dynamic MCP tool:`, error);
            return null;
        }
    }
}
//# sourceMappingURL=NativeToolCallParser.js.map