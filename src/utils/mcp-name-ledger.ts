/**
 * A process-wide ledger of MCP tool function names.
 *
 * buildMcpToolName sanitizes server and tool names before they reach the
 * model API, and the sanitizer deletes characters such as dots. A bare
 * split of the function name can therefore never return the original
 * names: a tool "System.readFile" reaches the server as "SystemreadFile"
 * (issue #2338). The ledger records the original pair under the exact
 * function name at advertisement time and hands it back at parse time.
 * It also indexes every record under the name's echo key, the string a
 * model produces when it rewrites each "--" separator as "__" (some
 * models also rewrite the remaining hyphens as underscores, so the key
 * treats "-" and "_" as equal, CR thread 4747545523), so a parser can
 * check all bindings of an echoed name before it resolves anything
 * (CR thread 4713678648).
 *
 * Records are scoped. Every build of an MCP tool list runs inside a scope
 * owned by the caller (McpHub creates one per server-list generation and
 * ends it when the list changes, CR thread 4727751392). A pair whose scope
 * ended stops being advertised; once it is the only pair ever recorded for
 * a name it keeps resolving, so a renamed server's tool works again. A
 * name that two live scopes advertise for two different pairs resolves to
 * nothing: no parse can know which pair the model means. Records made
 * without a scope are never released and behave like the pre-scope
 * process-wide ledger.
 *
 * A build that races past its scope's end records nothing (CR thread
 * 4728243023). A tool-list build can read the scope token and then land
 * its records after endMcpToolAliasScope ran, during or after the hub's
 * cleanup. Ending a scope strips only records that exist when it runs, so
 * a record made under the ended token afterwards would keep its scope
 * forever and make a live hub's later advertisement ambiguous. The ledger
 * tracks ended tokens and refuses their records.
 */

export interface McpToolAlias {
	serverName: string
	toolName: string
}

interface PairRecord extends McpToolAlias {
	/**
	 * The scopes currently advertising this pair. Ending a scope removes
	 * its token; a record whose scopes are all gone stays as history, so
	 * the collapse rule can still see the one pair the name ever had.
	 */
	scopes: Set<string>
}

const ledger = new Map<string, Map<string, PairRecord>>()

/**
 * Echo key -> the function names recorded under it. The key is the echo
 * form with "-" and "_" folded together, so a model that rewrites every
 * hyphen to an underscore still lands on the recorded binding. Two
 * distinct function names can share one key when a separator overlaps a
 * hyphen or underscore the name already carries: "mcp--svc_--ping" and
 * "mcp--svc--_ping" share "mcp__svc___ping". A shared key binds two pairs
 * to one name and must refuse (CR thread 4713678648).
 */
const echoIndex = new Map<string, string[]>()

/**
 * The echo key of a function name: every "--" run becomes "__", then the
 * leftover hyphens fold into underscores. Record and lookup run the same
 * replace, so a built name whose hyphens touch a separator (a server name
 * that ends in "-" builds "mcp--svc---tool") matches its echo key too.
 */
function echoKeyOf(name: string): string {
	return name.replace(/--/g, "__").replace(/-/g, "_")
}

/**
 * The scope of records made without one (the ToolRouter ranking path and
 * hub-less builds). It is never handed to endMcpToolAliasScope, so those
 * records live for the whole process.
 */
const UNSCOPED = ""

/**
 * The scope tokens that ended. Tokens are never reused (the counter grows),
 * so the set only ever marks scopes whose records must be refused. A build
 * holding one of these tokens raced past its scope's end; recording its
 * pair would leave it advertised forever (CR thread 4728243023).
 */
const endedScopes = new Set<string>()

let scopeCounter = 0

/**
 * Create a scope token. A build passes its scope to buildMcpToolName so
 * the records it makes can be released together when the caller's tool
 * list stops being current.
 */
export function createMcpToolAliasScope(): string {
	scopeCounter += 1
	return `mcp-alias-scope-${scopeCounter}`
}

/**
 * End a scope: every record it advertised stops being actively advertised.
 * The records themselves stay, so a name with exactly one lifetime pair
 * keeps resolving across scope ends. Ending an unknown scope does nothing.
 * The token joins the ended set, so a build that races past this call and
 * records afterwards is refused instead of leaving a record that counts as
 * advertised forever (CR thread 4728243023).
 */
export function endMcpToolAliasScope(scopeId: string): void {
	endedScopes.add(scopeId)
	for (const records of ledger.values()) {
		for (const record of records.values()) {
			record.scopes.delete(scopeId)
		}
	}
}

function pairKey(serverName: string, toolName: string): string {
	return JSON.stringify([serverName, toolName])
}

function recordsOf(functionName: string): PairRecord[] {
	const records = ledger.get(functionName)
	return records ? [...records.values()] : []
}

interface LedgerEntry {
	functionName: string
	record: PairRecord
}

function entriesOf(functionNames: string[]): LedgerEntry[] {
	return functionNames.flatMap((functionName) => recordsOf(functionName).map((record) => ({ functionName, record })))
}

/**
 * Record the original server and tool names under an advertised function
 * name, as advertised by the given scope (or without a scope).
 *
 * The first record for a name wins while every live scope repeats the same
 * pair. When live scopes record DIFFERENT pairs under the same name, the
 * name is ambiguous: resolveMcpToolAlias refuses it. A conflicted name
 * never resolves to one scope's pair, because that would route the other
 * scope's tool calls to the wrong server. When the conflicting scopes end,
 * the surviving pair resolves again.
 */
export function recordMcpToolAlias(functionName: string, serverName: string, toolName: string, scopeId?: string): void {
	if (scopeId !== undefined && endedScopes.has(scopeId)) {
		// The scope ended before this build's record landed (the
		// build-after-dispose race, CR thread 4728243023). Refuse it: the
		// pair must not count as advertised, and nothing would ever strip
		// its scope if it were recorded.
		return
	}
	let records = ledger.get(functionName)
	if (!records) {
		records = new Map()
		ledger.set(functionName, records)
	}
	const key = pairKey(serverName, toolName)
	const record = records.get(key)
	if (record) {
		record.scopes.add(scopeId ?? UNSCOPED)
	} else {
		records.set(key, { serverName, toolName, scopes: new Set([scopeId ?? UNSCOPED]) })
	}
	// Index the record under its echo key, computed by the same replace at
	// record and lookup time.
	const echo = echoKeyOf(functionName)
	const names = echoIndex.get(echo)
	if (names) {
		if (!names.includes(functionName)) {
			names.push(functionName)
		}
	} else {
		echoIndex.set(echo, [functionName])
	}
}

/**
 * Collapse entries to one resolvable pair. Exactly one live pair wins.
 * With no live pair, exactly one lifetime pair still resolves, so a name
 * keeps working across scope ends. Two distinct live pairs, or two
 * lifetime pairs with every scope gone, are ambiguous: no pair is safe to
 * return. No entries at all means the name is unknown. The surviving
 * entry's function name rides along, so an echoed input can report the
 * name an advertisement actually used.
 */
function collapseEntries(
	entries: LedgerEntry[],
): { pair: McpToolAlias; functionName: string } | "ambiguous" | "unknown" {
	const active = entries.filter((entry) => entry.record.scopes.size > 0)
	const pool = active.length > 0 ? active : entries
	const distinct = new Map<string, LedgerEntry>()
	for (const entry of pool) {
		distinct.set(pairKey(entry.record.serverName, entry.record.toolName), entry)
	}
	if (distinct.size === 1) {
		const entry = distinct.values().next().value
		if (!entry) {
			return "unknown"
		}
		return {
			pair: { serverName: entry.record.serverName, toolName: entry.record.toolName },
			functionName: entry.functionName,
		}
	}
	return distinct.size === 0 ? "unknown" : "ambiguous"
}

/**
 * Return the original pair recorded for a function name, if any.
 *
 * Ambiguous names resolve to undefined, like names no build ever produced.
 * Callers keep their legacy split for unknown names. parseMcpToolName tries
 * the exact and echo lookups first; both return nothing for an ambiguous
 * name, and its explicit ambiguity checks refuse the call before the
 * legacy split runs.
 */
export function resolveMcpToolAlias(functionName: string): McpToolAlias | undefined {
	const collapsed = collapseEntries(entriesOf([functionName]))
	return typeof collapsed === "string" ? undefined : collapsed.pair
}

/**
 * Whether a function name cannot safely resolve to any pair: two distinct
 * live scopes advertise different pairs for it, or two different pairs were
 * advertised and every scope has since ended.
 */
export function isMcpToolNameAmbiguous(functionName: string): boolean {
	return collapseEntries(entriesOf([functionName])) === "ambiguous"
}

/**
 * Return the pair bound to an echoed name, with the function name the
 * winning record used. The echo key folds "-" into "_", so an echo that
 * also rewrites hyphens lands on the recorded binding (CR thread
 * 4747545523). A key shared by two recorded names resolves to nothing
 * while they bind different pairs, like a conflicted name: the echo
 * cannot tell the scopes apart.
 */
export function resolveMcpToolEchoRecord(name: string): (McpToolAlias & { functionName: string }) | undefined {
	const names = echoIndex.get(echoKeyOf(name))
	if (!names) {
		return undefined
	}
	const collapsed = collapseEntries(entriesOf(names))
	return typeof collapsed === "string" ? undefined : { ...collapsed.pair, functionName: collapsed.functionName }
}

/**
 * Whether an echoed name cannot safely resolve to any pair: its key binds
 * more than one live pair, or more than one lifetime pair with every
 * scope gone. Such an echo must refuse instead of falling through to a
 * split of the wire form.
 */
export function isMcpToolEchoAmbiguous(name: string): boolean {
	const names = echoIndex.get(echoKeyOf(name))
	if (!names) {
		return false
	}
	return collapseEntries(entriesOf(names)) === "ambiguous"
}

/**
 * Drop every record.
 *
 * An explicit internal test seam: the ledger is process-wide, so specs
 * reset it between tests to isolate their own records. No production
 * path clears the ledger; scopes end their own records
 * (McpToolNameLedger.tla models EndScope, not a clear).
 *
 * @internal
 */
export function clearMcpToolAliases(): void {
	ledger.clear()
	echoIndex.clear()
	endedScopes.clear()
}
