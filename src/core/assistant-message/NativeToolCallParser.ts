import { parseJSON } from "partial-json"

import { type ToolName, toolNames, type FileEntry } from "@roo-code/types"
import { customToolRegistry } from "@roo-code/core"

import {
	type ToolUse,
	type McpToolUse,
	type ToolParamName,
	type NativeToolArgs,
	toolParamNames,
} from "../../shared/tools"
import { resolveToolAlias } from "../prompts/tools/filter-tools-for-mode"
import type {
	ApiStreamToolCallStartChunk,
	ApiStreamToolCallDeltaChunk,
	ApiStreamToolCallEndChunk,
} from "../../api/transform/stream"
import { MCP_TOOL_PREFIX, MCP_TOOL_SEPARATOR, parseMcpToolName, normalizeMcpToolName } from "../../utils/mcp-name"

/**
 * Helper type to extract properly typed native arguments for a given tool.
 * Returns the type from NativeToolArgs if the tool is defined there, otherwise never.
 */
type NativeArgsFor<TName extends ToolName> = TName extends keyof NativeToolArgs ? NativeToolArgs[TName] : never

/**
 * Parser for native tool calls (OpenAI-style function calling).
 * Converts native tool call format to ToolUse format for compatibility
 * with existing tool execution infrastructure.
 *
 * For tools with refactored parsers (e.g., read_file), this parser provides
 * typed arguments via nativeArgs. Tool-specific handlers should consume
 * nativeArgs directly rather than relying on synthesized legacy params.
 */
/**
 * Event types returned from raw chunk processing.
 */
export type ToolCallStreamEvent = ApiStreamToolCallStartChunk | ApiStreamToolCallDeltaChunk | ApiStreamToolCallEndChunk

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
	private static streamingToolCallsByScope = new WeakMap<
		object,
		Map<string, { id: string; name: string; argumentsAccumulator: string; nextPartialParseLength: number }>
	>()

	/**
	 * Generate a compound key from id and name for streaming tool call tracking.
	 *
	 * The encoding is injective: the delimiter is escaped inside each segment, so distinct
	 * (id, name) pairs — e.g. ("a::b", "c") and ("a", "b::c") — never share a key.
	 */
	public static makeStreamingKey(id: string, name: string): string {
		// Escape the escape character first, then every colon: a segment can then never
		// contain a raw colon (let alone the :: delimiter), and a trailing escaped
		// backslash cannot fuse with the delimiter to forge a new escape pair.
		const encode = (value: string) => value.split("\\").join("\\\\").split(":").join("\\:")
		return `${encode(id)}::${encode(name)}`
	}

	// Raw chunk tracking state (keyed by index from one API stream)
	private static rawChunkTrackersByScope = new WeakMap<
		object,
		Map<
			number,
			{
				id?: string
				name: string
				// Track whether the provider sent a name, including an empty name.
				nameSeen: boolean
				hasStarted: boolean
				deltaBuffer: string[]
			}
		>
	>()

	public static createScope(): object {
		return {}
	}

	private static getStreamingToolCalls(scope: object) {
		let streamingToolCalls = this.streamingToolCallsByScope.get(scope)
		if (!streamingToolCalls) {
			streamingToolCalls = new Map()
			this.streamingToolCallsByScope.set(scope, streamingToolCalls)
		}
		return streamingToolCalls
	}

	private static getRawChunkTracker(scope: object) {
		let rawChunkTracker = this.rawChunkTrackersByScope.get(scope)
		if (!rawChunkTracker) {
			rawChunkTracker = new Map()
			this.rawChunkTrackersByScope.set(scope, rawChunkTracker)
		}
		return rawChunkTracker
	}

	private static coerceOptionalBoolean(value: unknown): boolean | undefined {
		if (typeof value === "boolean") {
			return value
		}
		if (typeof value === "string") {
			const lower = value.trim().toLowerCase()
			if (lower === "true") {
				return true
			}
			if (lower === "false") {
				return false
			}
		}
		return undefined
	}

	/**
	 * Process a raw tool call chunk from the API stream.
	 * Handles tracking, buffering, and emits start/delta/end events.
	 *
	 * This is the entry point for providers that emit tool_call_partial chunks.
	 * Returns an array of events to be processed by the consumer.
	 */
	public static processRawChunk(
		chunk: {
			index: number
			id?: string
			name?: string
			arguments?: string
		},
		scope: object,
	): ToolCallStreamEvent[] {
		const events: ToolCallStreamEvent[] = []
		const { index, id, name, arguments: args } = chunk
		const rawChunkTracker = this.getRawChunkTracker(scope)

		let tracked = rawChunkTracker.get(index)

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
			}
			rawChunkTracker.set(index, tracked)
		}

		// Record id and name as they arrive (they may come in separate chunks).
		if (id) {
			tracked.id = id
		}

		// Lock the name once the tool call has started: the end events and the
		// consumer's compound keys use the start name, so a later chunk carrying a
		// different name must not rekey the tracked entry and orphan its state.
		if (name !== undefined && !tracked.hasStarted) {
			tracked.name = name
			tracked.nameSeen = true
		}

		// Emit start event only once both id and name are known. Using a local
		// non-null id keeps emitted events typed as id: string.
		if (!tracked.hasStarted && tracked.id && tracked.nameSeen) {
			const startedId = tracked.id
			events.push({
				type: "tool_call_start",
				id: startedId,
				name: tracked.name,
			})
			tracked.hasStarted = true

			// Flush buffered deltas accumulated during the pre-start window.
			for (const bufferedDelta of tracked.deltaBuffer) {
				events.push({
					type: "tool_call_delta",
					id: startedId,
					name: tracked.name,
					delta: bufferedDelta,
				})
			}
			tracked.deltaBuffer = []
		}

		// Emit delta event for argument chunks, buffering until start is emitted.
		if (args) {
			if (tracked.hasStarted && tracked.id) {
				events.push({
					type: "tool_call_delta",
					id: tracked.id,
					name: tracked.name,
					delta: args,
				})
			} else {
				tracked.deltaBuffer.push(args)
			}
		}

		return events
	}

	/**
	 * Finalize any remaining tool calls that weren't explicitly ended.
	 * Should be called at the end of stream processing.
	 */
	public static finalizeRawChunks(scope: object): ToolCallStreamEvent[] {
		const events: ToolCallStreamEvent[] = []
		const rawChunkTracker = this.rawChunkTrackersByScope.get(scope)

		if (rawChunkTracker) {
			for (const [, tracked] of rawChunkTracker.entries()) {
				if (tracked.hasStarted && tracked.id) {
					events.push({
						type: "tool_call_end",
						id: tracked.id,
						name: tracked.name,
					})
				}
			}
		}
		this.rawChunkTrackersByScope.delete(scope)

		return events
	}

	/**
	 * Clear all raw chunk tracking state.
	 * Should be called when a new API request starts.
	 */
	public static clearRawChunkState(scope: object): void {
		this.rawChunkTrackersByScope.delete(scope)
	}

	/**
	 * Start streaming a new tool call.
	 * Initializes tracking for incremental argument parsing.
	 * Accepts string to support both ToolName and dynamic MCP tools (mcp--serverName--toolName).
	 */
	public static startStreamingToolCall(id: string, name: string, scope: object): void {
		const key = this.makeStreamingKey(id, name)
		this.getStreamingToolCalls(scope).set(key, {
			id,
			name,
			argumentsAccumulator: "",
			nextPartialParseLength: 64 * 1024,
		})
	}

	/**
	 * Clear all streaming tool call state.
	 * Should be called when a new API request starts to prevent memory leaks
	 * from interrupted streams.
	 */
	public static clearAllStreamingToolCalls(scope: object): void {
		this.streamingToolCallsByScope.delete(scope)
	}

	/**
	 * Check if there are any active streaming tool calls.
	 * Useful for debugging and testing.
	 */
	public static hasActiveStreamingToolCalls(scope: object): boolean {
		return (this.streamingToolCallsByScope.get(scope)?.size ?? 0) > 0
	}

	/**
	 * Get the name of a streaming tool call by its compound key (id + name).
	 * Returns undefined if the tool call is not found.
	 */
	public static getStreamingToolName(key: string, scope: object): string | undefined {
		return this.streamingToolCallsByScope.get(scope)?.get(key)?.name
	}

	/**
	 * Get a streaming tool call entry by its id (legacy lookup for backward compatibility).
	 * Returns the first matching entry if multiple tools share the same id.
	 * @deprecated Use getStreamingToolName with compound key instead.
	 */
	public static getStreamingToolCallById(
		id: string,
		scope: object,
	): { id: string; name: string; argumentsAccumulator: string } | null {
		const streamingToolCalls = this.streamingToolCallsByScope.get(scope)
		if (!streamingToolCalls) {
			return null
		}
		for (const entry of streamingToolCalls.values()) {
			if (entry.id === id) {
				return entry
			}
		}
		return null
	}

	/**
	 * Process a chunk of JSON arguments for a streaming tool call.
	 * Uses partial-json-parser to extract values from incomplete JSON immediately.
	 * Returns a partial ToolUse with currently parsed parameters.
	 */
	public static processStreamingChunk(key: string, chunk: string, scope: object): ToolUse | null {
		const toolCall = this.streamingToolCallsByScope.get(scope)?.get(key)
		if (!toolCall) {
			return null
		}

		// Accumulate the JSON string
		toolCall.argumentsAccumulator += chunk

		// For dynamic MCP tools, we don't return partial updates - wait for final
		const mcpPrefix = MCP_TOOL_PREFIX + MCP_TOOL_SEPARATOR
		if (toolCall.name.startsWith(mcpPrefix)) {
			return null
		}

		// Re-parsing the entire JSON value for every streamed fragment becomes
		// quadratic for large write_to_file arguments. Keep small tool calls fully
		// responsive, then update the preview at exponentially spaced sizes.
		const length = toolCall.argumentsAccumulator.length
		if (length > 32 * 1024 && length < toolCall.nextPartialParseLength) {
			return null
		}
		if (length >= toolCall.nextPartialParseLength) {
			toolCall.nextPartialParseLength = length * 2
		}

		// Parse whatever we can from the incomplete JSON!
		// partial-json-parser extracts partial values (strings, arrays, objects) immediately
		try {
			const partialArgs = parseJSON(toolCall.argumentsAccumulator)

			// Resolve tool alias to canonical name
			const resolvedName = resolveToolAlias(toolCall.name) as ToolName
			// Preserve original name if it differs from resolved (i.e., it was an alias)
			const originalName = toolCall.name !== resolvedName ? toolCall.name : undefined

			// Create partial ToolUse with extracted values
			return this.createPartialToolUse(
				toolCall.id,
				resolvedName,
				partialArgs || {},
				true, // partial
				originalName,
			)
		} catch {
			// Even partial-json-parser can fail on severely malformed JSON
			// Return null and wait for next chunk
			return null
		}
	}

	/**
	 * Finalize a streaming tool call.
	 * Parses the complete JSON and returns the final ToolUse or McpToolUse.
	 */
	public static finalizeStreamingToolCall(key: string, scope: object): ToolUse | McpToolUse | null {
		const streamingToolCalls = this.streamingToolCallsByScope.get(scope)
		if (!streamingToolCalls) {
			return null
		}
		const toolCall = streamingToolCalls.get(key)
		if (!toolCall) {
			return null
		}

		// Parse the complete accumulated JSON
		// Cast to any for the name since parseToolCall handles both ToolName and dynamic MCP tools
		const finalToolUse = this.parseToolCall({
			id: toolCall.id,
			name: toolCall.name as ToolName,
			arguments: toolCall.argumentsAccumulator,
		})

		// Clean up streaming state
		streamingToolCalls.delete(key)
		// Stryker disable next-line ConditionalExpression: the guard and delete are both GC-only; observability is equivalent to the CallExpression rationale below.
		if (streamingToolCalls.size === 0) {
			// Stryker disable next-line CallExpression: deleting an empty WeakMap value is only observable as GC eligibility.
			this.streamingToolCallsByScope.delete(scope)
		}

		return finalToolUse
	}

	/**
	 * Recover a follow_up array from legacy XML tool-call markup that some
	 * models emit inside the question text (issue 1034). Two forms are read:
	 * `<follow_up>[...]</follow_up>` and `<parameter name="follow_up">[...]
	 * </parameter>`. Returns the recovered array and the question text with
	 * the legacy markup removed, or null when no parseable array is found.
	 */
	private static recoverFollowUpFromLegacyXml(question: string): { followUp: unknown[]; question: string } | null {
		// closeSource must stay a plain literal string: the position
		// collector and the matched-end arithmetic below use indexOf and
		// string length, not regex semantics.
		const patterns = [
			{
				open: /<follow_up>/g,
				closeSource: "</follow_up>",
			},
			{
				open: /<parameter\s+name=["']follow_up["']>/g,
				closeSource: "</parameter>",
			},
		].map((pattern) => ({
			...pattern,
			// One encoding of the close tag, collected once per recovery:
			// the candidate loop indexes these positions instead of
			// rescanning the tail per opening (review round 2026-12-08).
			closePositions: this.collectClosePositions(question, pattern.closeSource),
			closeCursor: 0,
		}))

		// Select the enclosing wrapper before tags inside its JSON payload
		// (review thread 4658490177). Match both forms and process the
		// earliest opening tag: a wrapper tag that appears inside another
		// form's payload opens later and must not be recovered first.
		// Every opening match is a candidate: a literal opening tag in the
		// prose (a dead open, review thread 4658490181) must not stop the
		// search when a later opening tag holds the real block.
		const candidates = patterns
			.flatMap((pattern) => {
				const opens: RegExpExecArray[] = []
				let open: RegExpExecArray | null

				while ((open = pattern.open.exec(question)) !== null) {
					opens.push(open)
				}

				return opens.map((openMatch) => ({ pattern, open: openMatch }))
			})
			.sort((a, b) => a.open.index - b.open.index)

		// No opening tag: nothing to recover, and the prefix counts below
		// are not worth one pass.
		if (candidates.length === 0) {
			return null
		}

		// Raw bracket-closer prefix counts over the question, one pass.
		// The completion walk reads them to prove a dead payload in
		// constant work when its payload adds no raw closers before the
		// bound, which bounds the repeated-unmatched-openings input
		// (review round 2026-12-08).
		const scanClosers = this.buildCloserCounts(question)

		// Opening candidates nested inside a rejected enclosing payload are
		// its string content, not recoverable wrappers (review thread
		// 4661230351): a non-array payload excludes them, while standalone
		// wrappers outside the rejected span still recover.
		const rejectedSpans: Array<[number, number]> = []

		for (const { pattern, open: openMatch } of candidates) {
			if (rejectedSpans.some(([start, end]) => openMatch.index >= start && openMatch.index < end)) {
				continue
			}

			// A closing tag inside a JSON string is payload content, not a
			// boundary (review thread 4658157957). Try every closing-tag
			// candidate until one yields a payload that parses to an array.
			const payloadStart = openMatch.index + openMatch[0].length

			// Malformed markup must not multiply the parse attempts: a
			// payload that cannot begin a JSON value fails at every closing
			// tag, and JSON.parse cannot succeed before the value's
			// structure completes (review thread 4848586559). The scan
			// bounds the loop to one attempt per opening; it is a superset
			// of JSON on invalid input, so no recoverable candidate is lost.
			// Completions past the last closing tag cannot end a candidate,
			// so the walk stops there too. Closing-tag positions come from
			// one precomputed list, and the closer counts prove a dead
			// opening whose payload adds no raw closers in constant work,
			// so that input does not rescan the tail
			// (review round 2026-12-08).
			// Close-tag positions come from one precomputed list. The
			// cursor below never rewinds: payloadStart is non-decreasing
			// per pattern because each pattern's openings come from one
			// non-overlapping global match scan, so each advance is final
			// for the rest of this recovery.
			const closes = pattern.closePositions
			while (pattern.closeCursor < closes.length && closes[pattern.closeCursor] < payloadStart) {
				pattern.closeCursor += 1
			}
			if (pattern.closeCursor === closes.length) {
				continue
			}
			const lastClose = closes[closes.length - 1]

			const completion = this.jsonCompletionOffset(question, payloadStart, lastClose, scanClosers)
			if (completion === null) {
				continue
			}

			for (let ci = pattern.closeCursor; ci < closes.length; ci += 1) {
				const closePos = closes[ci]
				if (closePos < completion) {
					continue
				}

				let parsed: unknown
				try {
					parsed = JSON.parse(question.slice(payloadStart, closePos).trim())
				} catch {
					// The value already completed, so every later candidate
					// carries the same value plus trailing garbage and
					// cannot parse either.
					break
				}

				const matchedEnd = closePos + pattern.closeSource.length

				if (!Array.isArray(parsed)) {
					// A well-formed enclosing wrapper whose payload is valid
					// JSON but not an array rejects its own recovery: tags
					// nested inside that payload are its content, not
					// wrappers (review thread 4661230351).
					rejectedSpans.push([openMatch.index, matchedEnd])
					break
				}

				// Remove the selected block by position, not by first
				// identical match: a string-identical copy inside a rejected
				// payload must survive (review thread 4801280585).
				// Tags inside a rejected payload are its string content: the
				// rejected spans survive verbatim in the shown question, and
				// the legacy wrapper tags outside them still go (review
				// thread 4848117269). Rejected spans end before the selected
				// block, so the tail needs no protection.
				// Strip the remaining legacy wrapper tags. The `\s` (not
				// `\s+`) before the attribute is enough: the `[^>]*` that
				// follows absorbs any further whitespace.
				const stripLegacyTags = (text: string): string =>
					text
						.replace(/<\/?question>/g, "")
						.replace(/<\/?invoke(?:\s[^>]*)?>/g, "")
						.replace(/<\/?parameter(?:\s[^>]*)?>/g, "")

				let head = ""
				let cursor = 0

				for (const [start, end] of rejectedSpans) {
					head += stripLegacyTags(question.slice(cursor, start)) + question.slice(start, end)
					cursor = end
				}

				head += stripLegacyTags(question.slice(cursor, openMatch.index))

				// The tail holds no rejected span (every span ends before the
				// selected block), so its legacy wrapper tags still go.
				const cleaned = (head + stripLegacyTags(question.slice(matchedEnd))).trim()

				return { followUp: parsed, question: cleaned }
			}
		}

		return null
	}

	/**
	 * Offset just past the first complete top-level JSON value in
	 * question[from..bound], or null when no value can complete by
	 * `bound`. Structural walk only: strings (with escapes), numbers,
	 * literals, and bracket depth. The walk accepts a superset of JSON on
	 * invalid input, so a found offset is never later than the first
	 * JSON.parse success, and a candidate before it can never parse.
	 *
	 * `scanClosers` proves a dead payload in constant work once the open
	 * depth exceeds every raw closer left before the bound: no value can
	 * complete, and the walk returns without scanning the rest. A payload
	 * with raw closers ahead still scans until its depth outruns them or
	 * the bound (review round 2026-12-08).
	 */
	private static jsonCompletionOffset(
		question: string,
		from: number,
		bound: number,
		scanClosers: Int32Array,
	): number | null {
		let i = from
		while (i <= bound && /\s/.test(question.charAt(i))) {
			i += 1
		}

		const start = question.charAt(i)
		if (start === "[" || start === "{") {
			let depth = 0
			while (i <= bound) {
				const ch = question.charAt(i)
				if (ch === '"') {
					i += 1
					while (i <= bound && question.charAt(i) !== '"') {
						i += question.charAt(i) === "\\" ? 2 : 1
					}
					if (i > bound) {
						return null
					}
					i += 1
				} else if (ch === "[" || ch === "{") {
					depth += 1
					// More unclosed brackets than closers left before the
					// bound: the depth can never return to zero, so no
					// value completes. The raw counts include characters
					// inside JSON strings, so the proof fires late, never
					// early.
					if (depth > scanClosers[bound + 1] - scanClosers[i]) {
						return null
					}
					i += 1
				} else if (ch === "]" || ch === "}") {
					depth -= 1
					i += 1
					if (depth === 0) {
						return i
					}
				} else {
					i += 1
				}
			}
			return null
		}

		if (start === '"') {
			i += 1
			while (i <= bound && question.charAt(i) !== '"') {
				i += question.charAt(i) === "\\" ? 2 : 1
			}
			if (i > bound) {
				return null
			}
			return i + 1
		}

		for (const literal of ["true", "false", "null"]) {
			if (question.startsWith(literal, i)) {
				return i + literal.length
			}
		}

		// number: -? digits (. digits)? ([eE] [+-]? digits)?
		let j = i
		if (question.charAt(j) === "-") {
			j += 1
		}
		if (!/\d/.test(question.charAt(j))) {
			return null
		}
		j += 1
		while (j <= bound && /\d/.test(question.charAt(j))) {
			j += 1
		}
		if (question.charAt(j) === ".") {
			j += 1
			if (!/\d/.test(question.charAt(j))) {
				return null
			}
			j += 1
			while (j <= bound && /\d/.test(question.charAt(j))) {
				j += 1
			}
		}
		if (question.charAt(j) === "e" || question.charAt(j) === "E") {
			j += 1
			if (question.charAt(j) === "+" || question.charAt(j) === "-") {
				j += 1
			}
			if (!/\d/.test(question.charAt(j))) {
				return null
			}
			j += 1
			while (j <= bound && /\d/.test(question.charAt(j))) {
				j += 1
			}
		}
		return j
	}

	/**
	 * Raw bracket-closer prefix counts over the question text, one pass.
	 * Entry x holds the count of "]" and "}" in question[0..x). The raw
	 * count includes characters inside JSON strings, which only delays
	 * the walk's dead-payload proof, never changes its result.
	 */
	private static buildCloserCounts(question: string): Int32Array {
		const closers = new Int32Array(question.length + 1)
		for (let i = 0; i < question.length; i += 1) {
			const ch = question.charAt(i)
			closers[i + 1] = closers[i] + (ch === "]" || ch === "}" ? 1 : 0)
		}
		return closers
	}

	/**
	 * Every start index of `closeSource` in `question`, ascending. One
	 * scan per pattern per recovery; the candidate loop reads these
	 * positions by index instead of rescanning the tail per opening.
	 */
	private static collectClosePositions(question: string, closeSource: string): number[] {
		const positions: number[] = []
		let pos = question.indexOf(closeSource)
		while (pos !== -1) {
			positions.push(pos)
			pos = question.indexOf(closeSource, pos + closeSource.length)
		}
		return positions
	}

	private static coerceOptionalNumber(value: unknown): number | undefined {
		if (typeof value === "number" && Number.isFinite(value)) {
			return value
		}
		if (typeof value === "string") {
			const n = Number(value)
			if (Number.isFinite(n)) {
				return n
			}
		}
		return undefined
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
	private static convertFileEntries(files: unknown[]): FileEntry[] {
		return files.map((file: unknown) => {
			const f = file as Record<string, unknown>
			const entry: FileEntry = { path: f.path as string }
			if (f.line_ranges && Array.isArray(f.line_ranges)) {
				entry.lineRanges = (f.line_ranges as unknown[])
					.map((range: unknown) => {
						// Handle tuple format: [start, end]
						if (Array.isArray(range) && range.length >= 2) {
							return { start: Number(range[0]), end: Number(range[1]) }
						}
						// Handle object format: { start: number, end: number }
						if (typeof range === "object" && range !== null && "start" in range && "end" in range) {
							const r = range as { start: unknown; end: unknown }
							return { start: Number(r.start), end: Number(r.end) }
						}
						// Handle legacy string format: "1-50"
						if (typeof range === "string") {
							const match = range.match(/^(\d+)-(\d+)$/)
							if (match) {
								return { start: parseInt(match[1], 10), end: parseInt(match[2], 10) }
							}
						}
						return null
					})
					.filter((r): r is { start: number; end: number } => r !== null)
			}
			return entry
		})
	}

	/**
	 * Create a partial ToolUse from currently parsed arguments.
	 * Used during streaming to show progress.
	 * @param originalName - The original tool name as called by the model (if different from canonical name)
	 */
	private static createPartialToolUse(
		_id: string,
		name: ToolName,
		partialArgs: Record<string, any>,
		partial: boolean,
		originalName?: string,
	): ToolUse | null {
		// Build stringified params for display/partial-progress UI.
		// NOTE: For streaming partial updates, we MUST populate params even for complex types
		// because tool.handlePartial() methods rely on params to show UI updates.
		const params: Partial<Record<ToolParamName, string>> = {}

		for (const [key, value] of Object.entries(partialArgs)) {
			if (toolParamNames.includes(key as ToolParamName)) {
				params[key as ToolParamName] = typeof value === "string" ? value : JSON.stringify(value)
			}
		}

		// Build partial nativeArgs based on what we have so far
		let nativeArgs: any = undefined

		// Track if legacy format was used (for telemetry)
		let usedLegacyFormat = false

		switch (name) {
			case "read_file":
				// Check for legacy format first: { files: [...] }
				// Handle both array and stringified array (some models double-stringify)
				if (partialArgs.files !== undefined) {
					let filesArray: unknown[] | null = null

					if (Array.isArray(partialArgs.files)) {
						filesArray = partialArgs.files
					} else if (typeof partialArgs.files === "string") {
						// Handle double-stringified case: files is a string containing JSON array
						try {
							const parsed = JSON.parse(partialArgs.files)
							if (Array.isArray(parsed)) {
								filesArray = parsed
							}
						} catch {
							// Not valid JSON, ignore
						}
					}

					if (filesArray && filesArray.length > 0) {
						usedLegacyFormat = true
						nativeArgs = {
							files: this.convertFileEntries(filesArray),
							_legacyFormat: true as const,
						}
					}
				}
				// New format: { path: "...", mode: "..." }
				if (!nativeArgs && partialArgs.path !== undefined) {
					nativeArgs = {
						path: partialArgs.path,
						mode: partialArgs.mode,
						offset: this.coerceOptionalNumber(partialArgs.offset),
						limit: this.coerceOptionalNumber(partialArgs.limit),
						indentation:
							partialArgs.indentation && typeof partialArgs.indentation === "object"
								? {
										anchor_line: this.coerceOptionalNumber(partialArgs.indentation.anchor_line),
										max_levels: this.coerceOptionalNumber(partialArgs.indentation.max_levels),
										max_lines: this.coerceOptionalNumber(partialArgs.indentation.max_lines),
										include_siblings: this.coerceOptionalBoolean(
											partialArgs.indentation.include_siblings,
										),
										include_header: this.coerceOptionalBoolean(
											partialArgs.indentation.include_header,
										),
									}
								: undefined,
					}
				}
				break

			case "attempt_completion":
				if (partialArgs.result) {
					nativeArgs = { result: partialArgs.result }
				}
				break

			case "execute_command":
				if (partialArgs.command) {
					nativeArgs = {
						command: partialArgs.command,
						cwd: partialArgs.cwd,
						timeout: partialArgs.timeout,
					}
				}
				break

			case "write_to_file":
				if (partialArgs.path || partialArgs.content) {
					nativeArgs = {
						path: partialArgs.path,
						content: partialArgs.content,
					}
				}
				break

			case "ask_followup_question":
				if (partialArgs.question !== undefined || partialArgs.follow_up !== undefined) {
					nativeArgs = {
						question: partialArgs.question,
						follow_up: Array.isArray(partialArgs.follow_up) ? partialArgs.follow_up : undefined,
					}
				}
				break

			case "apply_diff":
				if (partialArgs.path !== undefined || partialArgs.diff !== undefined) {
					nativeArgs = {
						path: partialArgs.path,
						diff: partialArgs.diff,
					}
				}
				break

			case "codebase_search":
				if (partialArgs.query !== undefined) {
					nativeArgs = {
						query: partialArgs.query,
						path: partialArgs.path,
					}
				}
				break

			case "generate_image":
				if (partialArgs.prompt !== undefined || partialArgs.path !== undefined) {
					nativeArgs = {
						prompt: partialArgs.prompt,
						path: partialArgs.path,
						image: partialArgs.image,
					}
				}
				break

			case "run_slash_command":
				if (partialArgs.command !== undefined) {
					nativeArgs = {
						command: partialArgs.command,
						args: partialArgs.args,
					}
				}
				break

			case "skill":
				if (partialArgs.skill !== undefined) {
					nativeArgs = {
						skill: partialArgs.skill,
						args: partialArgs.args,
					}
				}
				break

			case "search_files":
				if (partialArgs.path !== undefined || partialArgs.regex !== undefined) {
					nativeArgs = {
						path: partialArgs.path,
						regex: partialArgs.regex,
						file_pattern: partialArgs.file_pattern,
					}
				}
				break

			case "switch_mode":
				if (partialArgs.mode_slug !== undefined || partialArgs.reason !== undefined) {
					nativeArgs = {
						mode_slug: partialArgs.mode_slug,
						reason: partialArgs.reason,
					}
				}
				break

			case "update_todo_list":
				if (partialArgs.todos !== undefined) {
					nativeArgs = {
						todos: partialArgs.todos,
					}
				}
				break

			case "use_mcp_tool":
				if (partialArgs.server_name !== undefined || partialArgs.tool_name !== undefined) {
					nativeArgs = {
						server_name: partialArgs.server_name,
						tool_name: partialArgs.tool_name,
						arguments: partialArgs.arguments,
					}
				}
				break

			case "apply_patch":
				if (partialArgs.patch !== undefined) {
					nativeArgs = {
						patch: partialArgs.patch,
					}
				}
				break

			case "search_replace":
				if (
					partialArgs.file_path !== undefined ||
					partialArgs.old_string !== undefined ||
					partialArgs.new_string !== undefined
				) {
					nativeArgs = {
						file_path: partialArgs.file_path,
						old_string: partialArgs.old_string,
						new_string: partialArgs.new_string,
					}
				}
				break

			case "edit":
			case "search_and_replace":
				if (
					partialArgs.file_path !== undefined ||
					partialArgs.old_string !== undefined ||
					partialArgs.new_string !== undefined
				) {
					nativeArgs = {
						file_path: partialArgs.file_path,
						old_string: partialArgs.old_string,
						new_string: partialArgs.new_string,
						replace_all: this.coerceOptionalBoolean(partialArgs.replace_all),
					}
				}
				break

			case "edit_file":
				if (
					partialArgs.file_path !== undefined ||
					partialArgs.old_string !== undefined ||
					partialArgs.new_string !== undefined
				) {
					nativeArgs = {
						file_path: partialArgs.file_path,
						old_string: partialArgs.old_string,
						new_string: partialArgs.new_string,
						expected_replacements: partialArgs.expected_replacements,
					}
				}
				break

			case "list_files":
				if (partialArgs.path !== undefined) {
					nativeArgs = {
						path: partialArgs.path,
						recursive: this.coerceOptionalBoolean(partialArgs.recursive),
					}
				}
				break

			case "new_task":
				if (partialArgs.mode !== undefined || partialArgs.message !== undefined) {
					nativeArgs = {
						mode: partialArgs.mode,
						message: partialArgs.message,
						todos: partialArgs.todos,
					}
				}
				break

			default:
				break
		}

		const result: ToolUse = {
			type: "tool_use" as const,
			name,
			params,
			partial,
			nativeArgs,
		}

		// Preserve original name for API history when an alias was used
		if (originalName) {
			result.originalName = originalName
		}

		// Track legacy format usage for telemetry
		if (usedLegacyFormat) {
			result.usedLegacyFormat = true
		}

		return result
	}

	/**
	 * Convert a native tool call chunk to a ToolUse object.
	 *
	 * @param toolCall - The native tool call from the API stream
	 * @returns A properly typed ToolUse object
	 */
	public static parseToolCall<TName extends ToolName>(toolCall: {
		id: string
		name: TName
		arguments: string
	}): ToolUse<TName> | McpToolUse | null {
		// Check if this is a dynamic MCP tool (mcp--serverName--toolName)
		// Also handle models that output underscores instead of hyphens (mcp__serverName__toolName)
		const mcpPrefix = MCP_TOOL_PREFIX + MCP_TOOL_SEPARATOR

		if (typeof toolCall.name === "string") {
			// Normalize the tool name to handle models that output underscores instead of hyphens
			const normalizedName = normalizeMcpToolName(toolCall.name)
			if (normalizedName.startsWith(mcpPrefix)) {
				// Pass the original tool call but with normalized name for parsing
				return this.parseDynamicMcpTool({ ...toolCall, name: normalizedName })
			}
		}

		// Resolve tool alias to canonical name
		const resolvedName = resolveToolAlias(toolCall.name as string) as TName

		// Validate tool name (after alias resolution).
		if (!toolNames.includes(resolvedName as ToolName) && !customToolRegistry.has(resolvedName)) {
			console.error(`Invalid tool name: ${toolCall.name} (resolved: ${resolvedName})`)
			console.error(`Valid tool names:`, toolNames)
			return null
		}

		try {
			// Parse the arguments JSON string
			const args = toolCall.arguments === "" ? {} : JSON.parse(toolCall.arguments)

			// Build stringified params for display/logging.
			// Tool execution MUST use nativeArgs (typed) and does not support legacy fallbacks.
			const params: Partial<Record<ToolParamName, string>> = {}

			for (const [key, value] of Object.entries(args)) {
				// Validate parameter name
				if (!toolParamNames.includes(key as ToolParamName) && !customToolRegistry.has(resolvedName)) {
					console.warn(`Unknown parameter '${key}' for tool '${resolvedName}'`)
					console.warn(`Valid param names:`, toolParamNames)
					continue
				}

				// Convert to string for legacy params format
				const stringValue = typeof value === "string" ? value : JSON.stringify(value)
				params[key as ToolParamName] = stringValue
			}

			// Build typed nativeArgs for tool execution.
			// Each case validates the minimum required parameters and constructs a properly typed
			// nativeArgs object. If validation fails, we treat the tool call as invalid and fail fast.
			let nativeArgs: NativeArgsFor<TName> | undefined = undefined

			// Track if legacy format was used (for telemetry)
			let usedLegacyFormat = false

			switch (resolvedName) {
				case "read_file":
					// Check for legacy format first: { files: [...] }
					// Handle both array and stringified array (some models double-stringify)
					if (args.files !== undefined) {
						let filesArray: unknown[] | null = null

						if (Array.isArray(args.files)) {
							filesArray = args.files
						} else if (typeof args.files === "string") {
							// Handle double-stringified case: files is a string containing JSON array
							try {
								const parsed = JSON.parse(args.files)
								if (Array.isArray(parsed)) {
									filesArray = parsed
								}
							} catch {
								// Not valid JSON, ignore
							}
						}

						if (filesArray && filesArray.length > 0) {
							usedLegacyFormat = true
							nativeArgs = {
								files: this.convertFileEntries(filesArray),
								_legacyFormat: true as const,
							} as NativeArgsFor<TName>
						}
					}
					// New format: { path: "...", mode: "..." }
					if (!nativeArgs && args.path !== undefined) {
						nativeArgs = {
							path: args.path,
							mode: args.mode,
							offset: this.coerceOptionalNumber(args.offset),
							limit: this.coerceOptionalNumber(args.limit),
							indentation:
								args.indentation && typeof args.indentation === "object"
									? {
											anchor_line: this.coerceOptionalNumber(args.indentation.anchor_line),
											max_levels: this.coerceOptionalNumber(args.indentation.max_levels),
											max_lines: this.coerceOptionalNumber(args.indentation.max_lines),
											include_siblings: this.coerceOptionalBoolean(
												args.indentation.include_siblings,
											),
											include_header: this.coerceOptionalBoolean(args.indentation.include_header),
										}
									: undefined,
						} as NativeArgsFor<TName>
					}
					break

				case "attempt_completion":
					if (args.result) {
						nativeArgs = { result: args.result } as NativeArgsFor<TName>
					}
					break

				case "execute_command":
					if (args.command) {
						nativeArgs = {
							command: args.command,
							cwd: args.cwd,
							timeout: args.timeout,
						} as NativeArgsFor<TName>
					}
					break

				case "apply_diff":
					if (args.path !== undefined && args.diff !== undefined) {
						nativeArgs = {
							path: args.path,
							diff: args.diff,
						} as NativeArgsFor<TName>
					}
					break

				case "edit":
				case "search_and_replace":
					if (
						args.file_path !== undefined &&
						args.old_string !== undefined &&
						args.new_string !== undefined
					) {
						nativeArgs = {
							file_path: args.file_path,
							old_string: args.old_string,
							new_string: args.new_string,
							replace_all: this.coerceOptionalBoolean(args.replace_all),
						} as NativeArgsFor<TName>
					}
					break

				case "ask_followup_question": {
					// Some models trained on the removed XML tool-call format put the
					// follow_up data as XML markup inside the question text and send no
					// follow_up field (issue 1034). Recover it before the checks below.
					let question = args.question as string | undefined
					let followUp = args.follow_up as unknown

					if (question !== undefined && (followUp === undefined || followUp === null)) {
						const recovered = this.recoverFollowUpFromLegacyXml(question)

						// Stryker disable next-line ConditionalExpression: recovered is null only
						// when recovery already failed; forcing the branch dereferences null,
						// which the parseToolCall catch maps to the same null reject.
						if (recovered) {
							followUp = recovered.followUp
							question = recovered.question
							usedLegacyFormat = true
						}
					}

					// Require a question and a present follow_up. When follow_up is
					// present-but-not-an-array (e.g. an object/string/number produced by
					// incremental JSON parsing), we still construct nativeArgs and forward
					// the raw value so the tool can emit a precise "must be an array" error
					// instead of the generic parser failure, which would surface as a
					// misleading "Missing value for required parameter 'follow_up'" error.
					if (question !== undefined && followUp !== undefined) {
						nativeArgs = {
							question,
							follow_up: followUp,
						} as NativeArgsFor<TName>
					}
					break
				}

				case "codebase_search":
					if (args.query !== undefined) {
						nativeArgs = {
							query: args.query,
							path: args.path,
						} as NativeArgsFor<TName>
					}
					break

				case "generate_image":
					if (args.prompt !== undefined && args.path !== undefined) {
						nativeArgs = {
							prompt: args.prompt,
							path: args.path,
							image: args.image,
						} as NativeArgsFor<TName>
					}
					break

				case "run_slash_command":
					if (args.command !== undefined) {
						nativeArgs = {
							command: args.command,
							args: args.args,
						} as NativeArgsFor<TName>
					}
					break

				case "skill":
					if (args.skill !== undefined) {
						nativeArgs = {
							skill: args.skill,
							args: args.args,
						} as NativeArgsFor<TName>
					}
					break

				case "search_files":
					if (args.path !== undefined && args.regex !== undefined) {
						nativeArgs = {
							path: args.path,
							regex: args.regex,
							file_pattern: args.file_pattern,
						} as NativeArgsFor<TName>
					}
					break

				case "switch_mode":
					if (args.mode_slug !== undefined && args.reason !== undefined) {
						nativeArgs = {
							mode_slug: args.mode_slug,
							reason: args.reason,
						} as NativeArgsFor<TName>
					}
					break

				case "update_todo_list":
					if (args.todos !== undefined) {
						nativeArgs = {
							todos: args.todos,
						} as NativeArgsFor<TName>
					}
					break

				case "read_command_output":
					if (args.artifact_id !== undefined) {
						nativeArgs = {
							artifact_id: args.artifact_id,
							search: args.search,
							offset: args.offset,
							limit: args.limit,
						} as NativeArgsFor<TName>
					}
					break

				case "write_to_file":
					if (args.path !== undefined && args.content !== undefined) {
						nativeArgs = {
							path: args.path,
							content: args.content,
						} as NativeArgsFor<TName>
					}
					break

				case "use_mcp_tool":
					if (args.server_name !== undefined && args.tool_name !== undefined) {
						nativeArgs = {
							server_name: args.server_name,
							tool_name: args.tool_name,
							arguments: args.arguments,
						} as NativeArgsFor<TName>
					}
					break

				case "access_mcp_resource":
					if (args.server_name !== undefined && args.uri !== undefined) {
						nativeArgs = {
							server_name: args.server_name,
							uri: args.uri,
						} as NativeArgsFor<TName>
					}
					break

				case "apply_patch":
					if (args.patch !== undefined) {
						nativeArgs = {
							patch: args.patch,
						} as NativeArgsFor<TName>
					}
					break

				case "search_replace":
					if (
						args.file_path !== undefined &&
						args.old_string !== undefined &&
						args.new_string !== undefined
					) {
						nativeArgs = {
							file_path: args.file_path,
							old_string: args.old_string,
							new_string: args.new_string,
						} as NativeArgsFor<TName>
					}
					break

				case "edit_file":
					if (
						args.file_path !== undefined &&
						args.old_string !== undefined &&
						args.new_string !== undefined
					) {
						nativeArgs = {
							file_path: args.file_path,
							old_string: args.old_string,
							new_string: args.new_string,
							expected_replacements: args.expected_replacements,
						} as NativeArgsFor<TName>
					}
					break

				case "list_files":
					if (args.path !== undefined) {
						nativeArgs = {
							path: args.path,
							recursive: this.coerceOptionalBoolean(args.recursive),
						} as NativeArgsFor<TName>
					}
					break

				case "new_task":
					if (args.mode !== undefined && args.message !== undefined) {
						nativeArgs = {
							mode: args.mode,
							message: args.message,
							todos: args.todos,
						} as NativeArgsFor<TName>
					}
					break

				default:
					if (customToolRegistry.has(resolvedName)) {
						nativeArgs = args as NativeArgsFor<TName>
					}

					break
			}

			// Native-only: core tools must always have typed nativeArgs.
			// If we couldn't construct it, the model produced an invalid tool call payload.
			if (!nativeArgs && !customToolRegistry.has(resolvedName)) {
				throw new Error(
					`[NativeToolCallParser] Invalid arguments for tool '${resolvedName}'. ` +
						`Native tool calls require a valid JSON payload matching the tool schema. ` +
						`Received: ${JSON.stringify(args)}`,
				)
			}

			const result: ToolUse<TName> = {
				type: "tool_use" as const,
				name: resolvedName,
				params,
				partial: false, // Native tool calls are always complete when yielded
				nativeArgs,
			}

			// Preserve original name for API history when an alias was used
			if (toolCall.name !== resolvedName) {
				result.originalName = toolCall.name
			}

			// Track legacy format usage for telemetry
			if (usedLegacyFormat) {
				result.usedLegacyFormat = true
			}

			return result
		} catch (error) {
			console.error(
				`Failed to parse tool call arguments: ${error instanceof Error ? error.message : String(error)}`,
			)

			console.error(`Tool call: ${JSON.stringify(toolCall, null, 2)}`)
			return null
		}
	}

	/**
	 * Parse dynamic MCP tools (named mcp--serverName--toolName).
	 * These are generated dynamically by getMcpServerTools() and are returned
	 * as McpToolUse objects that preserve the original tool name.
	 */
	public static parseDynamicMcpTool(toolCall: { id: string; name: string; arguments: string }): McpToolUse | null {
		try {
			// Parse the arguments - these are the actual tool arguments passed directly
			const args = JSON.parse(toolCall.arguments || "{}")

			// Normalize the tool name to handle models that output underscores instead of hyphens
			// e.g., mcp__serverName__toolName -> mcp--serverName--toolName
			const normalizedName = normalizeMcpToolName(toolCall.name)

			// Extract server_name and tool_name from the tool name itself
			// Format: mcp--serverName--toolName (using -- separator)
			const parsed = parseMcpToolName(normalizedName)
			if (!parsed) {
				console.error(`Invalid dynamic MCP tool name format: ${toolCall.name} (normalized: ${normalizedName})`)
				return null
			}

			const { serverName, toolName } = parsed

			const result: McpToolUse = {
				type: "mcp_tool_use" as const,
				id: toolCall.id,
				// Keep the original tool name (e.g., "mcp--serverName--toolName") for API history
				name: toolCall.name,
				serverName,
				toolName,
				arguments: args,
				partial: false,
			}

			return result
		} catch (error) {
			console.error(`Failed to parse dynamic MCP tool:`, error)
			return null
		}
	}
}
