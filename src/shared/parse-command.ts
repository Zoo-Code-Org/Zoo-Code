import { parse } from "shell-quote"

import { MAX_PAYLOAD_SCAN_DEPTH, NUL, scanShellSyntax, unterminatedQuoteMessage } from "./parse-command-scanner"
import type { ScanOutcome, UnterminatedQuote } from "./parse-command-scanner"

// Glob tokens are a distinct shape: shell-quote keeps the glob text on
// `pattern` and collapses the word itself to the literal `glob` op. Every
// other operator token carries only `op`.
export type ShellToken = string | { op: "glob"; pattern: string } | { op: string } | { command: string }

export type { QuoteType, UnterminatedQuote } from "./parse-command-scanner"

/**
 * The result of parsing a command string.
 *
 * `commands` is the list of individual sub-commands. The splitter cuts on
 * unquoted newlines and chain operators. When `parseError` is non-null, the
 * command string is malformed. Causes: an unterminated quote or heredoc, an
 * expansion delimiter or arithmetic expression that never closes, a stray
 * closer, a raw NUL byte, substitution nesting beyond the re-scan depth cap,
 * the shell tokenizer rejecting the masked command, a `{` opener joined to
 * its `$` across a carriage-return continuation, a comment that ends at a
 * lone carriage return, a backslash escape inside a legacy backtick region,
 * a glob word inside a re-scanned substitution payload, or a host glob word
 * carrying a masked construct. `commands` then holds the
 * raw input as one opaque token.
 * Callers can surface the error without splitting unsafe fragments.
 *
 * Callers that only need the sub-command list can destructure `{ commands }`.
 * A caller that must tell a parse error from a normal single-command result
 * also inspects `parseError`.
 */
export interface ParseResult {
	commands: string[]
	parseError: UnterminatedQuote | null
}

/** The kinds of region the scanner tracks on its open-delimiter stack. */
export type FrameKind =
	| "posix-single"
	| "ansi-c"
	| "double"
	| "locale"
	| "command-substitution"
	| "process-substitution"
	| "parameter-expansion"
	| "backtick"

/**
 * True when `pattern` carries a placeholder for a construct whose masked text
 * can hide a command the executing shell may run: a command substitution
 * (`S`), a quote region (`Q`), a parameter expansion (`P`), a heredoc (`H`),
 * or an arithmetic expression (`A`). A glob word that swallows one of these
 * loses the only channel that extracts and checks the construct's payload.
 * Variables (`V`), redirections (`R`), and escaped glob characters (`g`)
 * restore verbatim and carry no payload, so a glob word sharing its word with
 * one of those keeps its main-line host-glob behavior. The pattern is built
 * from `NUL` rather than a literal so the sentinel stays the scan's single
 * source of truth.
 */
function carriesExecutablePlaceholder(pattern: string): boolean {
	return new RegExp(`${NUL}[SQPHA]\\d+${NUL}`).test(pattern)
}

/**
 * True when `token` carries a masked escaped glob character in the same word
 * as a placeholder whose inner commands this loop cannot prove it has seen.
 * Masking the escaped glob keeps the word out of the tokenizer's glob
 * collapse, which is what exempts an escaped wildcard from the
 * placeholder-glob rejection; carrying such a word past that rejection only
 * makes sense when every construct in it still reaches the checks. A
 * substitution (`S`) does: the loop consumes it as a segment boundary and
 * re-scans its payload in full. A parameter expansion (`P`), heredoc (`H`),
 * arithmetic expression (`A`), quote region (`Q`), or redirection (`R`) does
 * not: the executing shell expands a command substitution that sits inside
 * double quotes within one of them (`${x:-"$(rm y)"}`), and that nested
 * command is absent from the payload list the host word queues, while a
 * region's raw text is restored verbatim. Variables (`V`) carry no payload.
 * So only `S`, `V`, and the escaped characters themselves take the accept
 * path; any other placeholder riding a masked escaped glob keeps the
 * rejection. Both patterns are built from `NUL` so the sentinel stays the
 * scan's single source of truth.
 */
function escapedGlobRidesUncheckedPlaceholder(token: string): boolean {
	return new RegExp(`${NUL}g\\d+${NUL}`).test(token) && new RegExp(`${NUL}[PHAQR]\\d+${NUL}`).test(token)
}

/** Look up the raw text that a placeholder name stands for, or undefined. */
function lookupPlaceholder(name: string, outcome: ScanOutcome): string | undefined {
	const index = Number(name.slice(1))
	switch (name[0]) {
		case "Q":
			return outcome.quotes[index]
		case "H":
			return outcome.heredocs[index]
		case "P":
			return outcome.params[index]
		case "V":
			return outcome.variables[index]
		case "g":
			return outcome.escapedGlobs[index]
		case "R":
			return outcome.redirections[index]
		case "A":
			return outcome.arithmetic[index]
		case "S":
			// A substitution placeholder never reaches restoration: the tokenize
			// path consumes it as a segment boundary and routes its payload
			// through the re-scan, and a tokenizer rejection fails the whole
			// command closed before any restoration runs.
			return undefined
		default:
			return undefined
	}
}

/**
 * Replace every sentinel-delimited placeholder in `text` with its raw text.
 * Split on the sentinel rather than with a regex. By construction, a
 * placeholder name is everything between two sentinels. The scan rejects a raw
 * NUL in the input up front (see QuoteType "nul-byte"), so no input can carry
 * a sentinel that collides with the ones used here.
 */
function expandPlaceholders(text: string, outcome: ScanOutcome): string {
	// Stryker disable next-line BooleanLiteral: substitution placeholders never reach decision-path restoration (the word loop consumes them as segment boundaries), so no input distinguishes true from false here.
	return expandPlaceholdersWith(text, outcome, false)
}

/**
 * Message-path variant of `expandPlaceholders`: it also renders substitution
 * placeholders as their `$(…)` payload text. A rejection excerpt quotes the
 * offending word back to the reader, and dropping the substitution there would
 * hide the very construct the message names. Decision paths keep using
 * `expandPlaceholders`: a substitution payload reaches those through segment
 * extraction and the re-scan, never through restored host text.
 */
function expandPlaceholdersForMessage(text: string, outcome: ScanOutcome): string {
	return expandPlaceholdersWith(text, outcome, true)
}

function expandPlaceholdersWith(text: string, outcome: ScanOutcome, withSubstitutions: boolean): string {
	if (!text.includes(NUL)) {
		return text
	}
	const parts = text.split(NUL)
	let out = ""
	for (let p = 0; p < parts.length; p++) {
		if (p % 2 === 0) {
			out += parts[p]
			continue
		}
		if (withSubstitutions && parts[p][0] === "S") {
			// Stryker disable next-line StringLiteral: every `S<id>` name was emitted at its push, so the registry entry always exists and the fallback is unreachable.
			const raw = outcome.substitutions[Number(parts[p].slice(1))] ?? ""
			out += `$(${raw})`
			continue
		}
		const value = lookupPlaceholder(parts[p], outcome)
		if (value !== undefined) {
			out += value
		}
	}
	return out
}

/**
 * Split a command string into individual sub-commands. The splitter cuts on
 * chaining operators (&&, ||, ;, |, or &) and on unquoted newlines.
 *
 * One quote-aware scan (`scanShellSyntax`) does all structure analysis in a
 * single left-to-right pass. `shell-quote` then tokenizes the masked host
 * text:
 * - Quoted strings stay opaque. That includes multi-line quoted strings. That
 *   is why only unquoted newlines split commands. The key invariant: a newline
 *   inside a quoted string is argument text, never a separator.
 * - The scan extracts every command substitution with balanced-paren
 *   awareness, wherever it sits: nested, inside a `${…}` expansion, inside a
 *   process substitution, or inside a heredoc with an unquoted delimiter. Each
 *   becomes its own segment, so each inner command matches the allow/deny
 *   lists on its own. Parameter-expansion and heredoc hosts keep their
 *   verbatim text as one segment.
 * - PowerShell-style redirections (2>&1), variables, and arithmetic stay
 *   inside their host word.
 *
 * The result is a `ParseResult`. It contains the list of sub-commands and an
 * optional `parseError`. The error is non-null when the input cannot be
 * accounted for: an unterminated quote or heredoc, an expansion delimiter or
 * arithmetic expression opened but never closed, a stray closer, a raw NUL
 * byte, substitution nesting beyond the re-scan depth cap, or the shell
 * tokenizer rejecting the masked command. When `parseError` is set, the
 * `commands` array contains the raw input as a single opaque token. A command
 * whose structure the parser cannot fully account for must never reach
 * approval: the tool call fails with an error instead. It must not get a free
 * pass built on a partial decomposition.
 */
export function parseCommand(command: string): ParseResult {
	// A NUL byte is not whitespace. A NUL-bearing command therefore still
	// reaches the scan, where the nul-byte guard rejects it.
	if (!command?.trim()) {
		return { commands: [], parseError: null }
	}

	// Run the shared state-machine scan once. One pass yields the masked host
	// text, the extracted substitution payloads, and the structural-error
	// descriptor.
	const outcome = scanShellSyntax(command)

	// Reject syntactically malformed input. Return the raw input as a single
	// opaque token. Callers then surface the error to the agent instead of
	// splitting unsafe fragments that might be auto-approved in isolation.
	if (outcome.error !== null) {
		return { commands: [command], parseError: outcome.error }
	}

	const allCommands: string[] = []

	for (const line of outcome.host.split(/\r\n|\r|\n/)) {
		if (!line.trim()) {
			continue
		}
		allCommands.push(...parseLine(line, outcome, 0, false))
		if (outcome.error !== null) {
			return { commands: [command], parseError: outcome.error }
		}
	}

	return { commands: allCommands, parseError: null }
}

/**
 * Tokenize one masked host line into segments.
 *
 * A chain operator flushes the current segment. A substitution placeholder
 * also flushes, and it takes the place of its payload's own segments. The
 * payload is re-scanned through the same path, so nested substitutions become
 * independent segments. Placeholders that do not force a split join the
 * current word and are restored verbatim. Those are quotes, parameter
 * expansions, heredocs, variables, redirections, and arithmetic. A parameter
 * expansion, heredoc, or closed `$((…))` also queues its extracted inner
 * substitutions. They flush right after the host segment that still contains
 * their verbatim text.
 *
 * The scan records structural errors found while it recurses into payloads on
 * `outcome` (fail-closed). The caller checks `outcome` after every line.
 * `depth` counts payload re-entries, and `scanPayloadSegments` caps it.
 * `fromPayload` marks a re-scan of an extracted substitution payload: there a
 * glob token fails closed, because the reconstructed word would be the bare
 * literal `glob` instead of the files bash expands the pattern to.
 */
function parseLine(line: string, outcome: ScanOutcome, depth: number, fromPayload: boolean): string[] {
	let tokens: ShellToken[]
	try {
		tokens = parse(line) as ShellToken[]
	} catch {
		// The masked host text carries no active shell syntax, so a tokenizer
		// rejection means the decomposition cannot account for this line.
		// Splitting on operators here would not recurse into payloads — a
		// substitution's inner text would ride its host word, letting a hidden
		// command ride the host's allowlist match to an approval. Fail closed
		// on the shared error channel: the caller re-checks `outcome` after
		// every line and returns the raw input as one opaque token.
		// Both the line and the tokenizer's error text may echo payload
		// content (shell-quote embeds slices of the offending input). The
		// returned message reaches the model and the command-status UI, so
		// like the console warning it carries no content — only the fixed
		// classification, never an echo of the rejected command.
		console.warn(`shell-quote parse error: tokenizer rejected a ${line.length}-character command line`)
		outcome.error = {
			quoteType: "tokenize-failure",
			openIndex: 0,
			message: "Malformed command: shell tokenizer rejected the command.",
		}
		return []
	}

	const commands: string[] = []
	let current: string[] = []
	let pendingPayloads: string[] = []

	const flush = (): void => {
		if (current.length > 0) {
			commands.push(expandPlaceholders(current.join(" "), outcome))
			current = []
		}
		for (const raw of pendingPayloads) {
			commands.push(...scanPayloadSegments(raw, outcome, depth + 1))
		}
		pendingPayloads = []
	}

	for (const token of tokens) {
		if (typeof token === "object" && "op" in token) {
			if (["&&", "||", ";", "|", "&", "|&"].includes(token.op)) {
				flush()
			} else if (token.op === "glob" && fromPayload) {
				// The tokenizer reduces a glob word to `{ op: "glob" }` and
				// keeps the pattern only on `pattern`, which this
				// reconstruction drops. The re-scanned payload would then
				// carry the bare word `glob` — a word that matches allow and
				// deny prefixes no more specifically than the files bash may
				// expand the pattern to, and possibly to denylisted binaries.
				// That under-approximation cannot carry an approval, so the
				// payload fails closed on the shared error channel.
				outcome.error = {
					quoteType: "payload-glob",
					openIndex: 0,
					// The excerpt quotes the command back to the user, so expand
					// the placeholders first: the raw masked text would expose
					// the placeholder sentinel and internal names in a message
					// the model also reads. Substitutions render as their payload
					// text so the excerpt shows the construct it rejects.
					message: unterminatedQuoteMessage("payload-glob", 0, expandPlaceholdersForMessage(line, outcome)),
				}
				return []
			} else if (
				// Stryker disable next-line ConditionalExpression,LogicalOperator: only glob tokens carry `pattern` at runtime, so widening the `in` check (to true, or across the `&&`) sends every reachable token to the same branch; the operand exists only to type the pattern access.
				"pattern" in token &&
				carriesExecutablePlaceholder(token.pattern)
			) {
				// A host-level glob word that shares its word with a masked
				// construct swallows that construct's placeholder into the
				// collapsed pattern. The placeholder never reaches the word
				// loop below, so the construct's payload — a command
				// substitution's inner command — is never extracted,
				// re-scanned, or checked. The collapsed word `glob` then rides
				// the host's allow rule to an approval while bash runs the
				// embedded command. A glob word that shares its word only with
				// a payload-free variable or redirection keeps its main-line
				// host-glob behavior. Only placeholder-carrying glob words fail
				// closed, on the shared error channel like `payload-glob`.
				outcome.error = {
					quoteType: "placeholder-glob",
					openIndex: 0,
					// Expand before excerpting: the raw masked line would expose
					// the placeholder sentinel and internal names in a message
					// the model also reads. Substitutions render as their payload
					// text so the excerpt shows the construct it rejects.
					message: unterminatedQuoteMessage(
						"placeholder-glob",
						0,
						expandPlaceholdersForMessage(line, outcome),
					),
				}
				// Stryker disable next-line ArrayDeclaration: with the error already recorded, `parseCommand` discards this list and returns the raw input as the one opaque token, so no reachable test can observe the difference between `[]` and a non-empty list.
				return []
			} else {
				// Other operators (>, <) are part of the command word.
				current.push(token.op)
			}
			continue
		}
		if (typeof token !== "string") {
			continue
		}
		if (!token.includes(NUL)) {
			current.push(token)
			continue
		}
		// This word carries placeholders. A masked escaped glob sharing the
		// word with a placeholder whose inner commands this loop cannot prove
		// it has seen stays on the placeholder-glob rejection channel: masking
		// hides the word from the tokenizer's glob collapse, and a substitution
		// the region's payload list does not carry would otherwise ride the
		// accept path unexamined while the executing shell runs it.
		if (escapedGlobRidesUncheckedPlaceholder(token)) {
			outcome.error = {
				quoteType: "placeholder-glob",
				openIndex: 0,
				message: unterminatedQuoteMessage("placeholder-glob", 0, expandPlaceholdersForMessage(line, outcome)),
			}
			// Stryker disable next-line ArrayDeclaration: with the error already recorded, `parseCommand` discards this list and returns the raw input as the one opaque token, so no reachable test can observe the difference between `[]` and a non-empty list.
			return []
		}
		// Reconstruct the non-substitution placeholders for verbatim
		// restoration. Treat substitution placeholders as segment boundaries.
		const parts = token.split(NUL)
		let buf = ""
		for (let p = 0; p < parts.length; p++) {
			const part = parts[p]
			if (p % 2 === 0) {
				buf += part
				continue
			}
			const index = Number(part.slice(1))
			if (part[0] === "S") {
				if (buf) {
					current.push(buf)
					buf = ""
				}
				flush()
				commands.push(...scanPayloadSegments(outcome.substitutions[index] ?? "", outcome, depth + 1))
				continue
			}
			if (part[0] === "P") {
				pendingPayloads.push(...(outcome.paramPayloads[index] ?? []))
			}
			if (part[0] === "H") {
				pendingPayloads.push(...(outcome.heredocPayloads[index] ?? []))
			}
			if (part[0] === "A") {
				pendingPayloads.push(...(outcome.arithmeticPayloads[index] ?? []))
			}
			buf += `${NUL}${part}${NUL}`
		}
		if (buf) {
			current.push(buf)
		}
	}
	flush()

	return commands
}

/**
 * Re-scan an extracted substitution payload through the same scan and
 * tokenize path, so nested substitutions become independent segments. The scan
 * records structural errors on `outcome`, and the outer command then fails
 * closed. Each re-entry increments `depth`. Past `MAX_PAYLOAD_SCAN_DEPTH`, the
 * command fails closed as `nesting-too-deep`. It does not re-scan generated
 * nesting until the call stack overflows.
 */
function scanPayloadSegments(raw: string, outcome: ScanOutcome, depth: number): string[] {
	if (!raw.trim()) {
		return []
	}
	if (depth > MAX_PAYLOAD_SCAN_DEPTH) {
		outcome.error = {
			quoteType: "nesting-too-deep",
			openIndex: 0,
			message: unterminatedQuoteMessage("nesting-too-deep", 0, raw),
		}
		return []
	}
	const nested = scanShellSyntax(raw)
	if (nested.error !== null) {
		outcome.error = nested.error
		return []
	}
	const parts: string[] = []
	for (const line of nested.host.split(/\r\n|\r|\n/)) {
		if (!line.trim()) {
			continue
		}
		parts.push(...parseLine(line, nested, depth, true))
		if (nested.error !== null) {
			outcome.error = nested.error
			return []
		}
	}
	return parts
}
