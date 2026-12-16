import type { OpenAI } from "openai"

import { normalizeMcpToolName } from "../../../utils/mcp-name"

/**
 * Incremental recovery of pseudo tool-call markup from a text stream.
 *
 * Some local models (see issue #1429) write tool calls as plain text, e.g.
 * `<invoke name="x"><parameter name="p">v</parameter></invoke>`, optionally
 * wrapped in `<function_calls>`...`</function_calls>`. This scanner consumes
 * the content deltas of a streaming response and yields, in arrival order,
 * the text chunks that must reach the user plus the tool calls recovered
 * from that text.
 *
 * Design (independently specified in docs/architecture/tla/OllamaInvokeRecovery.tla):
 * - Text outside a marker candidate is emitted immediately. A hold covers
 *   only the bytes from the first marker candidate to the verdict, so it is
 *   bounded and never buffers the whole response. Two holds are deliberately
 *   unbounded and have NO size limit: an open block interior (turned back
 *   into text by a finish flush) and an unterminated rejected block.
 * - A recovered call is emitted when its block CLOSE resolves, not at the
 *   end of the stream. The caller emits native tool calls on arrival, so
 *   the sink order is resolution order: a native that arrives inside an
 *   open block runs before that block's recovered call, and a block that
 *   closed before a native arrival recovers first.
 * - A block quoted by markdown context (an open fenced code block,
 *   including one behind a block-quote or list-item container chain,
 *   an inline code span open on the opener's line, an indented-code
 *   or block-quoted opener line, an HTML comment or <pre> open on the
 *   opener's line) or by a narrative quoting cue on that line is
 *   never recovered; its bytes flush as text, and a rejected block's
 *   body stays text through its matching close, so no call nested in
 *   it can run. An unterminated block, an unknown tool name, an
 *   opener head that can never match the name-attribute grammar, and
 *   a block whose interior the parameter parser cannot consume
 *   completely (a repeated or empty parameter name, a nested
 *   parameter opener, or a value that fails schema conversion) also
 *   stay text. Wrapper tags are dropped only around a recovered
 *   call, together with the whitespace directly inside the skeleton.
 * - The verdict depends only on the byte content, so any chunking of the
 *   same response yields the same events.
 *
 * Not handled here (deliberate scope): JSON tool-call text, multi-line
 * code spans and multi-line HTML comments. Native tool calls never pass
 * through this class; the handler forwards them as they arrive.
 */

export type RecoveryEvent = { kind: "text"; text: string } | { kind: "call"; name: string; arguments: string }

const MARKERS = ["<function_calls>", "</function_calls>", "<invoke>", "</invoke>"] as const

/**
 * An invoke opener that carries a name: `<invoke` followed by one
 * whitespace byte, the same separators INVOKE_OPENER accepts. The
 * nameless `<invoke>` form stays a literal marker above.
 */
const INVOKE_OPENER_MARKER = /^<invoke(?=\s|$)/i

/** The marker classes the scanner can sit on. */
type Marker = (typeof MARKERS)[number] | "invoke-opener"

const WRAPPER_OPEN = "<function_calls>"
const WRAPPER_CLOSE = "</function_calls>"
const INVOKE_CLOSE = "</invoke>"

/**
 * Scanner phases: `safe` emits prose; `opener` sits on a marker candidate;
 * `wrapper` waits for the invoke opener behind a wrapper; `block` holds an
 * open invoke block; `tail` waits for the wrapper close behind a block.
 */
type Phase = "safe" | "opener" | "wrapper" | "block" | "tail"

const INVOKE_OPENER = /^<invoke\s+name\s*=\s*(?:"([^"]*)"|'([^']*)')\s*>/i
const PARAMETER_ANCHORED = /<parameter\s+name\s*=\s*(?:"([^"]*)"|'([^']*)')\s*>([\s\S]*?)<\/parameter>/iy
/** The bytes behind `<invoke` the opener grammar fixes before the value. */
const INVOKE_HEAD = "<invoke"
const NAME_ATTR = "name"

/**
 * True when the bytes behind `<invoke` can still grow into the opener
 * grammar INVOKE_OPENER accepts: whitespace, the `name` attribute, `=`,
 * a quoted value, then optional whitespace and `>`. A byte that
 * contradicts a fixed grammar position (a name that is not `name`, an
 * unquoted value, an unparsable tail) makes the candidate dead: no
 * later byte can complete it, so the hold must not wait for `>`.
 */
function canBecomeInvokeOpener(after: string): boolean {
	let i = 0
	while (i < after.length && /\s/.test(after[i])) {
		i += 1
	}
	for (let k = 0; k < NAME_ATTR.length; k++) {
		if (i >= after.length) {
			return true
		}
		if (after[i].toLowerCase() !== NAME_ATTR[k]) {
			return false
		}
		i += 1
	}
	while (i < after.length && /\s/.test(after[i])) {
		i += 1
	}
	if (i >= after.length) {
		return true
	}
	if (after[i] !== "=") {
		return false
	}
	i += 1
	while (i < after.length && /\s/.test(after[i])) {
		i += 1
	}
	if (i >= after.length) {
		return true
	}
	const quote = after[i]
	if (quote !== '"' && quote !== "'") {
		return false
	}
	const close = after.indexOf(quote, i + 1)
	if (close === -1) {
		return true
	}
	let tail = close + 1
	while (tail < after.length && /\s/.test(after[tail])) {
		tail += 1
	}
	// Past the value only whitespace then `>` can follow; any other
	// byte contradicts the grammar (a `>` here would have matched
	// INVOKE_OPENER, so the full-opener path is not this one).
	return tail >= after.length
}

/** True when `text` is a proper prefix of some marker. */
function isMarkerPrefix(text: string): boolean {
	const lower = text.toLowerCase()
	const literal = MARKERS.some((marker) => marker.length > text.length && marker.startsWith(lower))
	return literal || INVOKE_OPENER_MARKER.test(text)
}

/** The complete marker that starts `text`, if any. */
function matchMarker(text: string): Marker | undefined {
	const lower = text.toLowerCase()
	const literal = MARKERS.find((marker) => lower.startsWith(marker))
	if (literal !== undefined) {
		return literal
	}
	return INVOKE_OPENER_MARKER.test(text) ? "invoke-opener" : undefined
}

/** True when a hold must wait for more bytes to decide `text`. */
function couldStartMarker(text: string): boolean {
	return matchMarker(text) !== undefined || isMarkerPrefix(text)
}

/** Length of the longest prefix of `text` that can still grow into a marker. */
function deadCandidateLength(text: string): number {
	let length = 1
	while (length < text.length && isMarkerPrefix(text.slice(0, length + 1))) {
		length++
	}
	return length
}

/** Fenced-code-block state carried across lines. */
interface FenceState {
	char: "`" | "~"
	width: number
	/** The container prefix the opening fence line carried. */
	container: FenceContainer
}

/**
 * The Markdown container chain a fence lives in, outermost first: a
 * fence can sit in a block quote AND in a list item at once (`> - ~~~`),
 * and the closing fence is read behind the same chain, while an
 * unclosed fence ends when any level of its chain ends. A top-level
 * fence has no levels, so a quote-prefixed line inside it is literal
 * content, never a closer.
 */
type FenceContainer =
	| { kind: "none" }
	| { kind: "quote"; depth: number; inner: FenceContainer }
	| { kind: "list"; indent: number; inner: FenceContainer }

const QUOTE_PREFIX = /^(?: {0,3}> ?)+/
const QUOTE_LEVEL = /^ {0,3}> ?/
const LIST_MARKER = /^ {0,3}(?:[-+*]|\d{1,9}[.)])( +)/

/**
 * The container prefix chain of a complete line: how many bytes to
 * strip before reading the line's own block content, and which
 * container levels those bytes belong to. `column` is the document
 * column the strip point reaches and `base` the column the content
 * region starts at, so the fenced-opener check can measure
 * indentation in columns. A tab partly consumed by the strip keeps
 * its residual columns in the content region, and those columns count
 * toward each quote marker's three-column limit: a deeper marker ends
 * the chain, the line's rest is content. Quote and list
 * prefixes chain: `> - ~~~` opens its fence inside the quoted list
 * item, and continuation lines must carry the same chain.
 */
function lineContainer(line: string): { strip: number; container: FenceContainer; column: number; base: number } {
	let rest = line
	let strip = 0
	let column = 0
	let base = 0
	const levels: Array<{ kind: "quote"; depth: number } | { kind: "list"; indent: number }> = []
	for (;;) {
		const quote = QUOTE_PREFIX.exec(rest)
		if (quote !== null) {
			// CommonMark: a quote marker carries at most three columns of
			// indentation inside the enclosing content region. The
			// residual columns of a tab partly consumed at the previous
			// level count toward that limit even though the match only
			// sees the literal spaces behind it: a deeper marker is an
			// indented-code opener, so the chain ends and the rest of
			// the line stays content.
			if (column + quote[0].indexOf(">") - base > 3) {
				break
			}
			const depth = (quote[0].match(/>/g) ?? []).length
			strip += quote[0].length
			column += quote[0].length
			base = column
			rest = rest.slice(quote[0].length)
			if (quote[0].endsWith(">") && rest.startsWith("\t")) {
				// CommonMark: the optional space behind the marker may be
				// one column of a tab; the tab's remaining columns stay in
				// the content region, the same accounting the fenced-closer
				// path applies.
				strip += 1
				base = column + 1
				column += 4 - (column % 4)
				rest = rest.slice(1)
			}
			levels.push({ kind: "quote", depth })
			continue
		}
		const list = LIST_MARKER.exec(rest)
		if (list !== null) {
			// CommonMark: 1-4 spaces after the marker set the content
			// indent; a wider run indents the content by marker width + 1.
			const markerWidth = list[0].length - list[1].length
			const indent = list[1].length <= 4 ? list[0].length : markerWidth + 1
			levels.push({ kind: "list", indent })
			strip += indent
			column += indent
			base = column
			rest = rest.slice(list[0].length)
			continue
		}
		break
	}
	let container: FenceContainer = { kind: "none" }
	for (let i = levels.length - 1; i >= 0; i--) {
		const level = levels[i]
		// A list level wraps the chain too, so `- > ~~~` keeps its quote.
		container =
			level.kind === "quote"
				? { kind: "quote", depth: level.depth, inner: container }
				: { kind: "list", indent: level.indent, inner: container }
	}
	return { strip, container, column, base }
}

/**
 * The whitespace run at `start`: the byte offset where it ends and the
 * document column it reaches. CommonMark expands a tab to the next
 * four-column tab stop.
 */
function whitespaceRun(line: string, start: number, column: number): { at: number; column: number } {
	let at = start
	while (at < line.length) {
		const char = line[at]
		if (char === " ") {
			column += 1
		} else if (char === "	") {
			column += 4 - (column % 4)
		} else {
			break
		}
		at += 1
	}
	return { at, column }
}

/**
 * Bytes of `line` to strip while reading inside `container`, with the
 * document column the strip point reaches and the column the
 * container's content region starts at, or null when the line carries
 * no container prefix and so leaves the container. A tab partly
 * consumed by the strip keeps its residual columns in the content
 * region, which the fenced-closer check must count. `column` and
 * `base` carry the enclosing region's columns across the chain walk;
 * `lenientBlank` keeps a blank line inside a list item (a complete
 * blank line neither leaves the item nor closes the fence), while a
 * mid-line verdict passes false: its line is known to hold content.
 */
function containerStrip(
	container: FenceContainer,
	line: string,
	column = 0,
	base = 0,
	lenientBlank = true,
): { strip: number; column: number; base: number } | null {
	switch (container.kind) {
		case "none":
			return { strip: 0, column, base }
		case "quote": {
			let rest = line
			let stripped = 0
			for (let level = 0; level < container.depth; level++) {
				const match = QUOTE_LEVEL.exec(rest)
				if (match === null) {
					return null
				}
				// CommonMark: a quote marker carries at most three columns
				// of indentation inside the enclosing content region. The
				// residual columns of a tab partly consumed at the previous
				// level count toward that limit even though the match only
				// sees the literal spaces behind them.
				if (column + match[0].indexOf(">") - base > 3) {
					return null
				}
				stripped += match[0].length
				column += match[0].length
				base = column
				rest = rest.slice(match[0].length)
				if (match[0].endsWith(">") && rest.startsWith("\t")) {
					// CommonMark: the optional space behind the marker may
					// be one column of a tab; the tab's remaining columns
					// stay in the content region.
					stripped += 1
					base = column + 1
					column += 4 - (column % 4)
					rest = rest.slice(1)
				}
			}
			const inner = containerStrip(container.inner, rest, column, base, lenientBlank)
			return inner === null ? null : { strip: stripped + inner.strip, column: inner.column, base: inner.base }
		}
		case "list": {
			if (lenientBlank && /^\s*$/.test(line)) {
				// A blank line neither leaves the item nor closes the fence,
				// but a quote level inside it still ends on the blank.
				const blankInner = containerStrip(container.inner, line, column, base, lenientBlank)
				return blankInner === null ? null : { strip: 0, column, base }
			}
			// CommonMark expands a tab to the next four-column tab stop, so
			// a tab-indented line can satisfy the item's content indent:
			// measure columns, and strip the bytes that carry them. A tab
			// overshooting the indent leaves its residual columns to the
			// content region.
			const run = whitespaceRun(line, 0, column)
			if (run.column - base < container.indent) {
				return null
			}
			// A list marker byte at the indent boundary re-opens the item:
			// the next sibling item carries the chain from its own marker.
			const afterIndent = line.slice(run.at)
			if (afterIndent.startsWith("- ") && container.inner.kind === "quote") {
				const inner = containerStrip(container.inner, afterIndent, run.column, base, lenientBlank)
				return inner === null ? null : { strip: run.at + inner.strip, column: inner.column, base: inner.base }
			}
			const inner = containerStrip(
				container.inner,
				line.slice(run.at),
				run.column,
				base + container.indent,
				lenientBlank,
			)
			return inner === null ? null : { strip: run.at + inner.strip, column: inner.column, base: inner.base }
		}
	}
}

/**
 * Words that mark nearby markup as being talked about rather than
 * invoked (mirrors the vscode-lm.ts cue guard).
 */
const QUOTING_CUE_PATTERN =
	/\b(?:never|not|do not|don't|does not|doesn't|must not|mustn't|avoid|instead of|rather than|for example|such as|like this|as follows)\b|e\.g\.(?![A-Za-z0-9_])/gi

/** True when a quoting cue ends in the unterminated final sentence. */
function hasQuotingCue(line: string): boolean {
	const lastTerminator = Math.max(line.lastIndexOf("."), line.lastIndexOf("!"), line.lastIndexOf("?"))
	for (const match of line.matchAll(QUOTING_CUE_PATTERN)) {
		if (match.index + match[0].length > lastTerminator) {
			return true
		}
	}
	return false
}

export class InvokeRecoveryScanner {
	private readonly toolNames: ReadonlySet<string>
	/** All held bytes, from the marker candidate to the current end. */
	private pending = ""
	/** Bytes of `pending` already consumed by the matched skeleton. */
	private cursor = 0
	private phase: Phase = "safe"
	/** Name of the open block; set on entry, cleared only on a failed candidate or finish. */
	private openName: string | null = null
	/** Fenced block state; an open fence quotes any block. */
	private fence: FenceState | null = null
	/** Container of the fence closed on the last line, or null. */
	private closedFenceContainer: FenceContainer | null = null
	/** Completed-line count when the release was last set. */
	private closedReleaseLine = -1
	/** Completed lines fed to the fence context so far. */
	private linesCompleted = 0
	/** Bytes of the current (still incomplete) line already consumed. */
	private linePrefix = ""
	/** Bytes of the open block interior already searched for the close. */
	private blockScanned = 0
	/** Depth of nested invoke openers counted inside the open block. */
	private blockDepth = 0
	/** Depth of the rejected block flushed as text; 0 outside one. */
	private deadDepth = 0
	/** True when a wrapper opener preceded the recovered block. */
	private wrappedBlock = false
	/** Overlap tail of the block body kept for the close search. */
	private blockWindow = ""
	/** The delta of the current onText call, read by stepBlock. */
	private blockFeed = ""
	/** True once stepBlock has scanned in the current block. */
	private blockEntered = false

	constructor(
		toolNames: ReadonlySet<string>,
		private readonly toolSchemas?: ReadonlyMap<string, Record<string, unknown> | undefined>,
	) {
		this.toolNames = toolNames
	}

	/** Consumes one content delta and returns the events it settles. */
	onText(delta: string): RecoveryEvent[] {
		// stepBlock scans this delta; the held body is not sliced.
		this.blockFeed = delta
		this.pending += delta
		return this.drain()
	}

	/** Flushes everything still held at the end of the stream. */
	finish(): RecoveryEvent[] {
		const events: RecoveryEvent[] = []
		if (this.pending.length > 0) {
			events.push(...this.flush(this.pending.length))
		}
		this.openName = null
		this.deadDepth = 0
		this.blockDepth = 0
		this.blockEntered = false
		return events
	}

	/** Emits safe prose and resolves every verdict the bytes settle. */
	private drain(): RecoveryEvent[] {
		const events: RecoveryEvent[] = []
		for (;;) {
			if (this.phase === "safe") {
				if (this.deadDepth > 0) {
					// A rejected block is dead: its body stays text only.
					const [progress, ...settled] = this.stepDead()
					events.push(...settled)
					if (!progress) {
						return events
					}
					continue
				}
				const start = this.pending.indexOf("<")
				if (start === -1) {
					events.push(...this.flush(this.pending.length))
					return events
				}
				events.push(...this.flush(start))
				if (couldStartMarker(this.pending)) {
					this.phase = "opener"
					continue
				}
				// The '<' cannot open a marker; it is ordinary text.
				events.push(...this.flush(1))
				continue
			}
			const [progress, ...settled] = this.step()
			events.push(...settled)
			if (!progress) {
				return events
			}
		}
	}

	/** Advances the hold one step; returns progress and settled events. */
	private step(): [boolean, ...RecoveryEvent[]] {
		switch (this.phase) {
			case "opener":
				return this.stepOpener()
			case "wrapper":
				return this.stepWrapper()
			case "block":
				return this.stepBlock()
			case "tail":
				return this.stepTail()
			default:
				return [false]
		}
	}

	/** Decides the marker candidate at the hold start. */
	private stepOpener(): [boolean, ...RecoveryEvent[]] {
		const marker = matchMarker(this.pending)
		if (marker === WRAPPER_OPEN) {
			this.advance(marker.length)
			this.phase = "wrapper"
			return [true]
		}
		if (marker === "</invoke>" || marker === WRAPPER_CLOSE || marker === "<invoke>") {
			// A stray closer or a nameless invoke can never be a live call.
			return [true, ...this.flushHead(marker.length)]
		}
		if (marker === "invoke-opener") {
			return this.decideInvokeOpener()
		}
		// Not a complete marker: flush the dead candidate head and re-scan.
		if (!isMarkerPrefix(this.pending)) {
			return [true, ...this.flushHead(deadCandidateLength(this.pending))]
		}
		return [false]
	}

	/** Applies the verdict for a parsed invoke opener at the hold start. */
	private decideInvokeOpener(): [boolean, ...RecoveryEvent[]] {
		const opener = INVOKE_OPENER.exec(this.pending)
		if (!opener) {
			// The dead-candidate verdict runs first and depends only on
			// the bytes seen: a candidate that contradicts the opener
			// grammar (e.g. `<invoke nope`) can never match, so the
			// head flushes at once whether or not a '>' has arrived -
			// waiting would hold the rest of the stream until the
			// finish, and a '>' cut would let the verdict depend on the
			// chunking. A later '<' starts a fresh candidate.
			if (!canBecomeInvokeOpener(this.pending.slice(INVOKE_HEAD.length))) {
				const nextTag = this.pending.indexOf("<", 1)
				return [true, ...this.flushHead(nextTag === -1 ? this.pending.length : nextTag)]
			}
			// No closing '>' yet: wait for the tag to complete; a '>'
			// behind a grammar-consistent candidate is handled above.
			if (!this.pending.includes(">")) {
				return [false]
			}
			return [true, ...this.flushHead(this.pending.indexOf(">") + 1)]
		}
		// Normalize first: mcp__server__tool matches the offered
		// mcp--server--tool, and the call emits the normalized name.
		const name = normalizeMcpToolName(opener[1] ?? opener[2] ?? "")
		if (!this.toolNames.has(name) || this.isQuotedAtOpener()) {
			// Unknown tool or quoted context: the opener region stays text.
			// The body is dead too: it stays text through its own close.
			this.deadDepth += 1
			return [true, ...this.flushHead(opener[0].length)]
		}
		this.advance(opener[0].length)
		this.openName = name
		this.blockScanned = 0
		this.blockDepth = 0
		this.blockEntered = false
		this.wrappedBlock = false
		this.phase = "block"
		return [true]
	}

	/** Waits for the invoke opener behind a wrapper opener. */
	private stepWrapper(): [boolean, ...RecoveryEvent[]] {
		const wsEnd = this.leadingWhitespaceEnd()
		const rest = this.pending.slice(wsEnd)
		if (rest.length === 0) {
			return [false]
		}
		if (!couldStartMarker(rest)) {
			// Nothing invoke-shaped can follow the wrapper; the skeleton
			// region plus the killer byte stays text (the byte cannot open
			// a marker, or couldStartMarker would have passed).
			return [true, ...this.flushHead(wsEnd + 1)]
		}
		const opener = INVOKE_OPENER.exec(rest)
		if (!opener) {
			// The same byte-content verdict as the bare path, first:
			// a dead candidate flushes the skeleton plus its head at
			// once, whatever a '>' is doing behind it.
			if (!canBecomeInvokeOpener(rest.slice(INVOKE_HEAD.length))) {
				const nextTag = rest.indexOf("<", 1)
				return [true, ...this.flushHead(nextTag === -1 ? this.pending.length : wsEnd + nextTag)]
			}
			const tagEnd = rest.indexOf(">")
			if (tagEnd === -1) {
				// The tag is still forming; wait for its end.
				return [false]
			}
			// Malformed invoke tag: flush through it and re-scan after.
			return [true, ...this.flushHead(wsEnd + tagEnd + 1)]
		}
		// Normalize first: mcp__server__tool matches the offered
		// mcp--server--tool, and the call emits the normalized name.
		const name = normalizeMcpToolName(opener[1] ?? opener[2] ?? "")
		if (!this.toolNames.has(name) || this.isQuotedAtOpener()) {
			// Unknown tool or quoted context: the skeleton stays text.
			// The body is dead too: it stays text through its own close.
			this.deadDepth += 1
			return [true, ...this.flushHead(wsEnd + opener[0].length)]
		}
		this.advance(wsEnd - this.cursor + opener[0].length)
		this.openName = name
		this.blockScanned = 0
		this.blockDepth = 0
		this.blockEntered = false
		this.wrappedBlock = true
		this.phase = "block"
		return [true]
	}

	/**
	 * Holds the block interior until the matching `</invoke>` resolves the
	 * verdict. Nested `<invoke` openers raise the depth, so a close quoted
	 * inside a parameter value never ends the block. Case-insensitive search
	 * on the ORIGINAL string: a lowercased copy can change length (U+0130
	 * lowercases to two code points) and shift offsets. Each scan covers only
	 * the kept overlap tail plus the new delta, never the whole held body.
	 */
	private stepBlock(): [boolean, ...RecoveryEvent[]] {
		const overlap = INVOKE_CLOSE.length - 1
		// `scannedTo` is the absolute pending offset of the next byte the
		// head scan must re-present: bytes before it hold no undecided head.
		const scannedTo = this.cursor + this.blockScanned
		// A fresh block scans the interior already held; later scans see
		// only the overlap window plus the new delta.
		const fresh = !this.blockEntered ? this.pending.slice(scannedTo) : this.blockFeed
		this.blockEntered = true
		const scan = this.blockWindow + fresh
		const base = scannedTo - this.blockWindow.length
		const head = /<\/?invoke/gi
		let match: RegExpExecArray | null
		let next = scannedTo + fresh.length
		while ((match = head.exec(scan)) !== null) {
			const at = base + match.index
			// Invariant: base + scan.length never exceeds pending.length
			// (fresh always ends at the held end); a head at the very end
			// is decided by the after-byte check below, not here.
			if (at + match[0].length > this.pending.length) {
				// The head ends the held bytes; its kind is not decided yet.
				next = at
				break
			}
			const after = this.pending[at + match[0].length] ?? ""
			next = at + match[0].length
			if (match[0][1] === "/") {
				if (after !== ">") {
					continue
				}
				if (this.blockDepth > 0) {
					this.blockDepth -= 1
					continue
				}
				const name = this.openName ?? ""
				const body = this.pending.slice(this.cursor, at)
				const args = parseInvokeParametersComplete(body, this.toolSchemas?.get(name))
				this.blockScanned = 0
				this.blockDepth = 0
				this.blockEntered = false
				this.blockWindow = ""
				if (args === null) {
					// A body the parameter parser cannot consume completely is
					// a malformed candidate: the whole block, tags included,
					// stays text. The parser is the verdict, not a best-effort
					// extraction that drops source bytes.
					this.openName = null
					return [true, ...this.flushHead(at + INVOKE_CLOSE.length)]
				}
				this.drop(at + INVOKE_CLOSE.length)
				this.phase = "tail"
				return [true, { kind: "call", name, arguments: args }]
			}
			if (after === ">" || /\s/.test(after)) {
				this.blockDepth += 1
			}
		}
		this.blockScanned = next - this.cursor
		// Re-present the overlap before the scan position next delta, so a
		// head split across deltas is seen whole; scanned bytes stay scanned.
		const from = Math.max(this.cursor, next - overlap)
		this.blockWindow = this.pending.slice(from, next)
		return [false]
	}

	/** Waits for the optional wrapper close behind a recovered block. */
	private stepTail(): [boolean, ...RecoveryEvent[]] {
		const wsEnd = this.leadingWhitespaceEnd()
		const rest = this.pending.slice(wsEnd)
		if (rest.length === 0) {
			return [false]
		}
		const marker = matchMarker(rest)
		// After a bare block the close is prose, not skeleton residue.
		if (marker === WRAPPER_CLOSE && this.wrappedBlock) {
			this.drop(wsEnd + WRAPPER_CLOSE.length)
			// Only the closer next to the block is skeleton residue;
			// a further closer is prose and must reach the text sink.
			this.phase = "safe"
			return [true]
		}
		if (marker === undefined && isMarkerPrefix(rest) && rest.length > 0) {
			return [false]
		}
		// No wrapper close follows: back to prose scanning at the cursor.
		this.drop(this.cursor)
		this.phase = "safe"
		return [true]
	}

	/** End of the whitespace run at the cursor. */
	private leadingWhitespaceEnd(): number {
		const match = /^\s*/.exec(this.pending.slice(this.cursor))
		return this.cursor + (match ? match[0].length : 0)
	}

	/** Moves the cursor over consumed skeleton bytes; the bytes stay. */
	private advance(n: number): void {
		this.cursor += n
	}

	/**
	 * Silently removes the consumed skeleton bytes before `n`. The
	 * bytes never reach the text sink, so they never join the markdown
	 * context: a fence marker inside a recovered parameter value is
	 * tool input, not surrounding Markdown, and must not quote a
	 * later block.
	 */
	private drop(n: number): void {
		if (n <= 0) {
			return
		}
		this.pending = this.pending.slice(n)
		this.cursor = Math.max(0, this.cursor - n)
	}

	/** Moves the first `n` bytes of `pending` to the text sink. */
	private flush(n: number): RecoveryEvent[] {
		if (n <= 0) {
			return []
		}
		const text = this.pending.slice(0, n)
		this.pending = this.pending.slice(n)
		this.cursor = Math.max(0, this.cursor - n)
		this.feedContext(text)
		if (this.pending.length === 0) {
			this.phase = "safe"
			this.openName = null
		}
		return [{ kind: "text", text }]
	}

	/** Flushes the dead skeleton head and returns to safe scanning. */
	private flushHead(n: number): RecoveryEvent[] {
		const events = this.flush(n)
		this.phase = "safe"
		return events
	}

	/**
	 * Scans a rejected block's body as text only: nested openers raise
	 * the depth and closes lower it, so an inner call can never
	 * recover inside the block that was refused.
	 */
	private stepDead(): [boolean, ...RecoveryEvent[]] {
		const lt = this.pending.indexOf("<")
		if (lt === -1) {
			return this.pending.length === 0 ? [false] : [true, ...this.flush(this.pending.length)]
		}
		if (lt > 0) {
			return [true, ...this.flush(lt)]
		}
		if (/^<\/invoke>/i.test(this.pending)) {
			this.deadDepth -= 1
			return [true, ...this.flush(INVOKE_CLOSE.length)]
		}
		if (this.pending.slice(0, INVOKE_HEAD.length).toLowerCase() === INVOKE_HEAD) {
			if (this.pending.length === INVOKE_HEAD.length) {
				return [false]
			}
			const next = this.pending[INVOKE_HEAD.length]
			if (next !== undefined) {
				// Any invoke head raises the depth: an unpaired close
				// must not release the dead block early.
				const tagEnd = this.pending.indexOf(">")
				if (tagEnd === -1) {
					return [false]
				}
				this.deadDepth += 1
				return [true, ...this.flush(tagEnd + 1)]
			}
			return [true, ...this.flush(1)]
		}
		if (/^<\/?i?n?v?o?k?e?$/i.test(this.pending)) {
			// A partial marker head: hold until its kind is decided.
			return [false]
		}
		return [true, ...this.flush(1)]
	}

	/**
	 * True when markdown context quotes a block at its opener: an open
	 * fenced code block, the fence opener of the current line (the
	 * info string behind a fence marker is literal, and the fence
	 * state updates only when the line completes), or an inline code
	 * span open at this point of the current line. CommonMark: a span
	 * closes only on a run of the same width, and fence lines are
	 * fence syntax, never span delimiters.
	 */
	private isQuotedAtOpener(): boolean {
		// CommonMark: an unclosed fence ends when the current line
		// leaves its container (a fenced block has no lazy
		// continuation), so the stored fence state quotes this opener
		// only while the line so far still strips into that container.
		// The verdict line is known to hold content, so the blank-line
		// leniency is off: an empty prefix leaves a quoted or list
		// container instead of staying inside it.
		if (this.fence !== null) {
			const held = containerStrip(this.fence.container, this.linePrefix, 0, 0, false)
			// A list-held fence also quotes a bare line: the line is one
			// of the item's content lines only while it carries the item
			// indent, and that indent is what the fence holds open.
			const chainHasList = (c: FenceContainer): boolean =>
				c.kind === "list" || (c.kind === "quote" && chainHasList(c.inner))
			const listHeld = chainHasList(this.fence.container) && !held
			if (held !== null) {
				return true
			}
			if (listHeld) {
				// A bare line inside a list-held fence: the fence holds
				// the item open for the whole item, quote guard or not.
				return true
			}
		}
		if (this.fenceOpenerOf(this.linePrefix) !== null) {
			return true
		}
		let activeWidth = 0
		for (const run of this.linePrefix.matchAll(/`+/g)) {
			const width = run[0].length
			if (activeWidth === 0) {
				activeWidth = width
			} else if (width === activeWidth) {
				activeWidth = 0
			}
		}
		if (activeWidth > 0) {
			return true
		}
		// Indented code: an opener line that opens with 4+ columns of
		// whitespace is code (tab stops of 4; current line only).
		const indent = /^[ \t]+/.exec(this.linePrefix)
		if (indent !== null) {
			let col = 0
			for (const ch of indent[0]) {
				col = ch === "\t" ? col + (4 - (col % 4)) : col + 1
			}
			if (col >= 4) {
				return true
			}
		}
		// A block-quote marker on a line that opens no fence quotes the
		// block. A line whose fence just closed still leaves its marker
		// in the prefix, so the close must release it: track whether the
		// marker belonged to the closed fence's container.
		if (/^ {0,3}>/.test(this.linePrefix) && this.fenceOpenerOf(this.linePrefix) === null) {
			// The release covers only the line right after the close:
			// once another line completes, later lines quote again.
			const justClosed =
				this.fence === null &&
				this.closedFenceContainer !== null &&
				this.linesCompleted - this.closedReleaseLine < 1
			if (!justClosed) {
				return true
			}
		}

		// An HTML comment opened on the current line quotes the block.
		const comment = this.linePrefix.lastIndexOf("<!--")
		if (comment !== -1 && !this.linePrefix.includes("-->", comment)) {
			return true
		}
		// A <pre> opened on the current line quotes the block.
		const pre = this.linePrefix.search(/<pre[\s>]/i)
		if (pre !== -1 && !this.linePrefix.slice(pre).includes("</pre")) {
			return true
		}
		// A quoting cue in the last open sentence of the line marks
		// the opener as narrative text, not as a call.
		return hasQuotingCue(this.linePrefix)
	}

	/**
	 * Feeds the bytes that reach the text sink into the markdown
	 * context: fence open/close on complete lines, plus the
	 * partial-line carry for span checks. Only `flush` calls this;
	 * skeleton bytes leave `pending` through `drop` and stay invisible
	 * to the quoting context.
	 */
	private feedContext(text: string): void {
		// linePrefix never holds a newline: only the new text is
		// searched, so a long carried line is not scanned again.
		let at = 0
		for (;;) {
			const newline = text.indexOf("\n", at)
			if (newline === -1) {
				break
			}
			const complete = this.linePrefix + text.slice(at, newline)
			this.linePrefix = ""
			at = newline + 1
			this.linesCompleted += 1
			const wasFenced = this.fence !== null
			this.advanceFence(complete)
			if (wasFenced && this.fence === null && this.closedFenceContainer !== null) {
				this.closedReleaseLine = this.linesCompleted
			}
			// (The close release stays until the next line's verdict:
			// a close sets it at this newline, and the verdict on the
			// following line is the only reader.)
		}
		this.linePrefix += text.slice(at)
	}

	/** Applies one complete line to the fence state. */
	private advanceFence(line: string): void {
		const fence = this.fence
		if (fence === null) {
			this.detectFence(line)
			return
		}
		// A CRLF pair leaves its CR on the line; the container strip and
		// the closer read must not treat it as content.
		const bareLine = line.endsWith("\r") ? line.slice(0, -1) : line
		const stripped = containerStrip(fence.container, bareLine)
		// A bare matching closer ends a list-held fence on its own line,
		// even without the item indent; a wider run still closes, and a
		// shorter run leaves the fence open like any content line.
		if (stripped === null && fence.container.kind === "list") {
			const run = (
				fence.char === "~"
					? /^\s*(?:[-+*] |\d{1,9}[.)] | {0,3}> ?)*(~{3,})[ \t]*$/
					: /^\s*(?:[-+*] |\d{1,9}[.)] | {0,3}> ?)*(`{3,})[ \t]*$/
			).exec(bareLine)
			if (run !== null && run[1].length >= fence.width) {
				this.fence = null
				this.closedFenceContainer = fence.container
				return
			}
			if (stripped === null) {
				// A content line without the item indent still sits inside
				// a list-held fence: the item holds the block open.
				return
			}
		}
		if (stripped === null) {
			// CommonMark ends an unclosed fenced block when its container
			// ends; the line is then read outside that container, so it
			// may open a new fence.
			this.fence = null
			this.closedFenceContainer = fence.container
			this.detectFence(line)
			return
		}
		// Fence lines are read behind the opening fence's own
		// container: a quote-prefixed line inside a top-level fence
		// is literal content, and only a same-container line can
		// close the fence.
		const content = bareLine.slice(stripped.strip)
		// The closing fence may sit at most three columns inside the
		// container, measured at tab stops: a tab partly consumed by
		// the strip keeps its residual columns in the content, so
		// a tab-space closer line deeper than three columns stays
		// fence content instead of ending the block. The depth is
		// measured from the container's content-region column, never
		// from the prefix byte length: a quote marker whose padding
		// is one column of a tab starts the content behind that
		// column, at a different column than the bytes it stripped.
		const base = stripped.base
		const run = whitespaceRun(content, 0, stripped.column)
		const body = content.slice(run.at)
		let width = 0
		while (width < body.length && body[width] === fence.char) {
			width += 1
		}
		if (run.column - base <= 3 && width >= fence.width && /^[ \t]*\r?$/.test(body.slice(width))) {
			this.fence = null
			this.closedFenceContainer = fence.container
		}
	}

	/**
	 * The fence a complete line opens outside any fence, or null. The
	 * line's own container prefix is skipped, so a quoted or list-held
	 * fence is still a fence and the block it wraps stays quoted. The
	 * fence may sit at most three columns inside the container,
	 * measured at tab stops like the closing-fence check: a tab partly
	 * consumed by the strip leaves residual columns the allowance must
	 * count. Pure: `detectFence` stores the result,
	 * `isQuotedAtOpener` reads the current line's prefix without
	 * touching the state.
	 */
	private fenceOpenerOf(line: string): FenceState | null {
		const { strip, container, column, base } = lineContainer(line)
		const content = line.slice(strip)
		const run = whitespaceRun(content, 0, column)
		if (run.column - base > 3) {
			// Past the fence allowance: an indented block, not a fence.
			return null
		}
		const body = content.slice(run.at)
		const tilde = /^(~{3,})/.exec(body)
		if (tilde) {
			// A tilde fence accepts any info string.
			return { char: "~", width: tilde[1].length, container }
		}
		const backtick = /^(`{3,})/.exec(body)
		if (backtick && !body.slice(backtick[0].length).includes("`")) {
			// A backtick fence's info string must contain no backtick.
			return { char: "`", width: backtick[1].length, container }
		}
		return null
	}

	/** Opens a fence on a complete line outside any fence. */
	private detectFence(line: string): void {
		const opened = this.fenceOpenerOf(line)
		if (opened !== null) {
			this.closedFenceContainer = null
		}
		this.fence = opened
	}
}

/** A nested parameter opener inside a value fails the scan closed. */
const NESTED_PARAMETER_OPENER = /<parameter\b/i

/** One declared parameter type after union resolution. */
type DeclaredParam = { type: string; nullable: boolean }

/**
 * Resolves a declared type or union: a bracketed union holding "null"
 * makes the other member nullable, a null-only union is the null type,
 * and two non-null members leave the declaration unresolved.
 */
function resolveTypeUnion(type: unknown): DeclaredParam | undefined {
	const types = (Array.isArray(type) ? type : [type]).filter((member): member is string => typeof member === "string")
	if (types.length === 0) {
		return undefined
	}
	const nonNull = types.filter((member) => member !== "null")
	if (nonNull.length === 0) {
		return { type: "null", nullable: false }
	}
	if (nonNull.length > 1) {
		return undefined
	}
	return { type: nonNull[0] ?? "", nullable: types.includes("null") }
}

/** Reads the declared type of one parameter from a tool schema. */
function declaredParamType(schema: Record<string, unknown> | undefined, name: string): DeclaredParam | undefined {
	const properties = schema?.properties
	if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
		return undefined
	}
	const declared = (properties as Record<string, unknown>)[name]
	if (declared === null || typeof declared !== "object") {
		return undefined
	}
	const record = declared as Record<string, unknown>
	if (record.type !== undefined) {
		return resolveTypeUnion(record.type)
	}
	const branches = Array.isArray(record.anyOf) ? record.anyOf : []
	return resolveTypeUnion(
		branches.map((branch) =>
			branch !== null && typeof branch === "object" ? (branch as Record<string, unknown>).type : undefined,
		),
	)
}

/**
 * Converts one raw parameter string to the declared type: an
 * undeclared or string type stays literal; other types parse as
 * JSON and fail closed when the parse or the type check fails.
 */
function convertLeakedParamValue(raw: string, declared: DeclaredParam | undefined): { value: unknown } | undefined {
	if (declared === undefined || declared.type === "string") {
		return { value: raw }
	}
	if (declared.type === "null") {
		return raw === "null" ? { value: null } : undefined
	}
	const matches = structuredParamCheckValue(declared.type)
	if (!matches) {
		return undefined
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		return undefined
	}
	if (parsed === null) {
		return declared.nullable ? { value: null } : undefined
	}
	return matches(parsed) ? { value: parsed } : undefined
}

/** The structural check for a declared type, or undefined if unsupported. */
function structuredParamCheckValue(type: string): ((value: unknown) => boolean) | undefined {
	switch (type) {
		case "object":
			return (value) => typeof value === "object" && value !== null && !Array.isArray(value)
		case "array":
			return (value) => Array.isArray(value)
		case "number":
			return (value) => typeof value === "number" && Number.isFinite(value)
		case "integer":
			return (value) => typeof value === "number" && Number.isInteger(value)
		case "boolean":
			return (value) => typeof value === "boolean"
		default:
			return undefined
	}
}

/**
 * Parses the `<parameter name="k">v</parameter>` pairs of a block body
 * into a JSON arguments string, or null when the pairs do not consume
 * the complete body: a malformed interior is a failed candidate whose
 * block stays text. Only whitespace may sit between and around the
 * pairs, and an empty interior is the valid parameterless block.
 * An empty or repeated name and a nested `<parameter` opener fail
 * the scan closed, so a value can never rebind an earlier argument.
 * Values convert to the schema's declared types, or stay strings
 * when no schema is supplied. The sticky flag alone anchors each
 * pair at the scan position.
 */
function parseInvokeParametersComplete(body: string, schema: Record<string, unknown> | undefined): string | null {
	// A null prototype keeps a "__proto__" parameter name an own
	// property: an ordinary object's inherited setter would swallow
	// the assignment and drop the value. Object.hasOwn is the
	// duplicate check that also sees a "__proto__" name.
	const args: Record<string, unknown> = Object.create(null)
	const properties = schema?.properties
	const typed = properties !== null && typeof properties === "object" && !Array.isArray(properties)
	let at = 0
	const skipWhitespace = () => {
		while (at < body.length && /\s/.test(body[at])) {
			at += 1
		}
	}
	skipWhitespace()
	while (at < body.length) {
		PARAMETER_ANCHORED.lastIndex = at
		const match = PARAMETER_ANCHORED.exec(body)
		if (match === null) {
			return null
		}
		const key = match[1] ?? match[2] ?? ""
		const value = match[3] ?? ""
		if (!key || Object.hasOwn(args, key) || NESTED_PARAMETER_OPENER.test(value)) {
			// A repeat could overwrite path or command, and a nested
			// opener is a second block, not data: fail closed.
			return null
		}
		if (typed && !Object.hasOwn(properties as Record<string, unknown>, key)) {
			// A name the schema does not declare cannot convert.
			return null
		}
		const converted = convertLeakedParamValue(value, declaredParamType(schema, key))
		if (converted === undefined) {
			return null
		}
		args[key] = converted.value
		at = PARAMETER_ANCHORED.lastIndex
		skipWhitespace()
	}
	return JSON.stringify(args)
}

/**
 * Collects the offered tool names from request metadata. Recovery stays
 * off when no usable function tool is offered, so plain chat behavior is
 * byte-identical to the unpatched handler.
 */
export function offeredToolNames(tools: OpenAI.Chat.ChatCompletionTool[] | undefined): Set<string> {
	const names = new Set<string>()
	for (const tool of tools ?? []) {
		if (tool?.type === "function" && typeof tool.function?.name === "string" && tool.function.name) {
			names.add(tool.function.name)
		}
	}
	return names
}

/**
 * Collects each offered tool's parameter schema by name, so the
 * scanner can convert recovered values to the declared types.
 */
export function offeredToolSchemas(
	tools: OpenAI.Chat.ChatCompletionTool[] | undefined,
): ReadonlyMap<string, Record<string, unknown> | undefined> {
	const schemas = new Map<string, Record<string, unknown> | undefined>()
	for (const tool of tools ?? []) {
		if (tool?.type === "function" && typeof tool.function?.name === "string" && tool.function.name) {
			const parameters = tool.function.parameters
			schemas.set(
				tool.function.name,
				parameters !== null && typeof parameters === "object"
					? (parameters as Record<string, unknown>)
					: undefined,
			)
		}
	}
	return schemas
}
