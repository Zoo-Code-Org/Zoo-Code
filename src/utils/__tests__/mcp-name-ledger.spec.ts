import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
	clearMcpToolAliases,
	createMcpToolAliasScope,
	endMcpToolAliasScope,
	isMcpToolNameAmbiguous,
} from "../mcp-name-ledger"
import { buildMcpToolName, normalizeMcpToolName, parseMcpToolName } from "../mcp-name"

/**
 * The ledger makes the advertised function name resolvable to the original
 * server and tool names. sanitizeMcpName deletes characters (dots, spaces,
 * "@", ...), so a bare split can never return them. buildMcpToolName records
 * the original pair; parseMcpToolName reads it back. Names that were never
 * built keep the legacy split behavior.
 *
 * Invariant under test (docs/architecture/tla/McpToolNameLedger.tla,
 * ExactRoundTrip): a resolved pair was advertised under that exact name.
 */

// A server and a tool whose names carry characters that sanitizeMcpName
// deletes. The issue reports dots: "System.readFile" reaches the server as
// "SystemreadFile".
const DOTTED_CASES: Array<[string, string]> = [
	["System.reader", "readFile"],
	["my.server", "read.file"],
	["System.reader", "read.file"],
	["a.b.c", "d.e.f"],
	["svc-1.0", "get.user.info"],
	["my server", "my.tool"],
	["server@name", "tool!name"],
	["3com.server", "404.report"],
]

describe("mcp tool name ledger", () => {
	beforeEach(() => {
		clearMcpToolAliases()
	})

	afterEach(() => {
		clearMcpToolAliases()
	})

	describe("round trip through the ledger", () => {
		it.each(DOTTED_CASES)("returns the original pair for %s / %s", (serverName, toolName) => {
			const functionName = buildMcpToolName(serverName, toolName)
			expect(parseMcpToolName(functionName)).toStrictEqual({
				serverName,
				toolName,
			})
		})

		it("resolves the issue example: a dotted tool name survives the wire", () => {
			// Issue 2338: a tool name like "System.readFile" is called as
			// "SystemreadFile". The model echoes the advertised name; the parse
			// must hand back the name the server registered.
			const functionName = buildMcpToolName("system", "System.readFile")
			const parsed = parseMcpToolName(normalizeMcpToolName(functionName))
			expect(parsed).toStrictEqual({
				serverName: "system",
				toolName: "System.readFile",
			})
		})

		it("resolves a name the model echoes with underscore separators", () => {
			// Models (especially Claude) rewrite "mcp--x--y" as "mcp__x__y".
			// The parser normalizes separators before it consults the ledger.
			const functionName = buildMcpToolName("System.reader", "read.file")
			const underscored = functionName.replace(/--/g, "__")
			expect(parseMcpToolName(underscored)).toStrictEqual({
				serverName: "System.reader",
				toolName: "read.file",
			})
		})

		it("returns the original names when the function name is truncated at 64 chars", () => {
			const serverName = "very.long.server.name.that.keeps.going.and.going"
			const toolName = "an.extremely.long.tool.name.with.dots.inside.it"
			const functionName = buildMcpToolName(serverName, toolName)
			expect(functionName.length).toBeLessThanOrEqual(64)
			expect(parseMcpToolName(functionName)).toStrictEqual({
				serverName,
				toolName,
			})
		})

		it("repeated builds of one pair stay resolvable (the repeat test, deduplicated per CR thread 4747545592)", () => {
			const functionName = buildMcpToolName("a.b", "c.d")
			buildMcpToolName("a.b", "c.d")
			buildMcpToolName("a.b", "c.d")
			expect(parseMcpToolName(functionName)).toStrictEqual({
				serverName: "a.b",
				toolName: "c.d",
			})
		})
	})

	describe("collision policy", () => {
		it("a cross-scope conflict marks the name ambiguous and refuses to route it", () => {
			// "one.server"/"tool" and "oneserver"/"tool" both build
			// mcp--oneserver--tool. One function name advertised for two pairs
			// has no safe resolution: parsing must not hand either scope's
			// pair to the call, because one of the two scopes would receive
			// the other's traffic.
			const first = buildMcpToolName("one.server", "tool")
			const second = buildMcpToolName("oneserver", "tool")
			expect(second).toBe(first)
			expect(parseMcpToolName(first)).toBeNull()
			expect(parseMcpToolName(normalizeMcpToolName(first))).toBeNull()
		})

		it("a conflict stays refused when either pair is rebuilt", () => {
			buildMcpToolName("one.server", "tool")
			buildMcpToolName("oneserver", "tool")
			buildMcpToolName("one.server", "tool")
			expect(parseMcpToolName("mcp--oneserver--tool")).toBeNull()
		})

		it("a pair held in two scopes still conflicts after the first scope ends", () => {
			// CR thread 4747545479: re-recording must ATTACH the second scope
			// to the existing record (record.scopes.add). One pair recorded in
			// scope one and scope two, scope one ends, then a colliding pair
			// records in scope two: the name binds the live survivor AND the
			// live collision, so it must refuse. Without the scopes.add line
			// the re-record never joins scope two, the ended scope kills the
			// only active hold, and the name would wrongly resolve to the
			// colliding pair instead of refusing.
			const first = createMcpToolAliasScope()
			const functionName = buildMcpToolName("one.server", "tool", first)
			buildMcpToolName("one.server", "tool", first)

			const second = createMcpToolAliasScope()
			buildMcpToolName("one.server", "tool", second)
			expect(parseMcpToolName(functionName)).toStrictEqual({
				serverName: "one.server",
				toolName: "tool",
			})

			endMcpToolAliasScope(first)

			buildMcpToolName("oneserver", "tool", second)

			expect(parseMcpToolName(functionName)).toBeNull()
			expect(parseMcpToolName(normalizeMcpToolName("mcp__oneserver__tool"))).toBeNull()
		})
	})

	describe("scoped records", () => {
		it("restores resolution once the conflicting scope ends", () => {
			// CR thread 4727751392 (PR 2669): "one.server"/"tool" and
			// "oneserver"/"tool" both build mcp--oneserver--tool. While both
			// scopes are live the name is ambiguous and stays unresolved.
			// Once the first scope ends (McpHub replaces the server), the
			// surviving pair must resolve again, through the raw name, the
			// normalized form, and the model's underscore echo.
			const first = createMcpToolAliasScope()
			buildMcpToolName("one.server", "tool", first)
			expect(parseMcpToolName("mcp--oneserver--tool")).toStrictEqual({
				serverName: "one.server",
				toolName: "tool",
			})

			const second = createMcpToolAliasScope()
			expect(buildMcpToolName("oneserver", "tool", second)).toBe("mcp--oneserver--tool")
			expect(parseMcpToolName("mcp--oneserver--tool")).toBeNull()
			expect(parseMcpToolName("mcp__oneserver__tool")).toBeNull()

			endMcpToolAliasScope(first)

			expect(parseMcpToolName("mcp--oneserver--tool")).toStrictEqual({
				serverName: "oneserver",
				toolName: "tool",
			})
			expect(parseMcpToolName(normalizeMcpToolName("mcp__oneserver__tool"))).toStrictEqual({
				serverName: "oneserver",
				toolName: "tool",
			})
			expect(parseMcpToolName("mcp__oneserver__tool")).toStrictEqual({
				serverName: "oneserver",
				toolName: "tool",
			})
		})

		it("keeps a single record resolvable after its scope ends", () => {
			// A name whose pair was advertised by one scope only keeps
			// resolving across scope ends: the exact pair is still the only
			// pair ever recorded for the name, so handing it back stays safe.
			const scope = createMcpToolAliasScope()
			const functionName = buildMcpToolName("a.b", "c.d", scope)
			endMcpToolAliasScope(scope)
			expect(parseMcpToolName(functionName)).toStrictEqual({
				serverName: "a.b",
				toolName: "c.d",
			})
		})

		it("resolves a fresh scope's pair after the older scopes end", () => {
			// Two live scopes held two pairs. Both end; a new scope
			// advertises a third pair. The live pair is the only active one,
			// so it resolves even though two older pairs were recorded.
			const first = createMcpToolAliasScope()
			buildMcpToolName("one.server", "tool", first)
			const second = createMcpToolAliasScope()
			buildMcpToolName("oneserver", "tool", second)
			endMcpToolAliasScope(first)
			endMcpToolAliasScope(second)

			const third = createMcpToolAliasScope()
			buildMcpToolName("one.server.", "tool", third)
			expect(parseMcpToolName("mcp--oneserver--tool")).toStrictEqual({
				serverName: "one.server.",
				toolName: "tool",
			})
		})

		it("builds without a scope keep the process-wide behavior", () => {
			// Records made without a scope (the ToolRouter ranking path and
			// hub-less builds) live for the whole process, like every record
			// did before scopes: a conflict between two unscoped builds never
			// restores, because neither scope ever ends.
			buildMcpToolName("one.server", "tool")
			buildMcpToolName("oneserver", "tool")
			expect(parseMcpToolName("mcp--oneserver--tool")).toBeNull()
		})

		it("a build racing past its scope's end records nothing", () => {
			// CR thread 4728243023 (PR 2669 round 4): dispose ends the hub's
			// scope while a tool-list build may already hold the token. The
			// late record must be refused: nothing strips its scope after the
			// end, so it would count as advertised forever. The name keeps
			// resolving to the one pair its live build ever recorded.
			const stale = createMcpToolAliasScope()
			buildMcpToolName("System.readFile", "run", stale)
			endMcpToolAliasScope(stale)

			buildMcpToolName("SystemreadFile", "run", stale)

			expect(parseMcpToolName("mcp--SystemreadFile--run")).toStrictEqual({
				serverName: "System.readFile",
				toolName: "run",
			})
		})

		it("the stale record does not block a live hub's advertisement", () => {
			// The harm the refusal prevents: a record under the ended token
			// would stay active forever, so a live hub advertising its own
			// pair under the same function name would find the name
			// ambiguous and the call would stop resolving.
			const stale = createMcpToolAliasScope()
			buildMcpToolName("System.readFile", "run", stale)
			endMcpToolAliasScope(stale)
			buildMcpToolName("SystemreadFile", "run", stale)

			const live = createMcpToolAliasScope()
			buildMcpToolName("System.readFile", "run", live)
			expect(parseMcpToolName("mcp--SystemreadFile--run")).toStrictEqual({
				serverName: "System.readFile",
				toolName: "run",
			})
		})
	})

	describe("echoed names with internal double underscores", () => {
		it("resolves an echo whose server name carries double underscores", () => {
			// sanitizeMcpName keeps underscores, so a server "svc__prod"
			// records mcp--svc__prod--readfile. The model echoes every
			// separator as "__": mcp__svc__prod__readfile. The first and last
			// "__" are separators, the middle one belongs to the server.
			const functionName = buildMcpToolName("svc__prod", "readfile")
			expect(functionName).toBe("mcp--svc__prod--readfile")
			const echoed = functionName.replace(/--/g, "__")
			expect(parseMcpToolName(echoed)).toStrictEqual({
				serverName: "svc__prod",
				toolName: "readfile",
			})
		})

		it("resolves an echo whose tool name carries double underscores", () => {
			const functionName = buildMcpToolName("svc", "read__file")
			const echoed = functionName.replace(/--/g, "__")
			expect(parseMcpToolName(echoed)).toStrictEqual({
				serverName: "svc",
				toolName: "read__file",
			})
		})

		it("an echo matching two different recorded names resolves to nothing", () => {
			// mcp__svc__prod__readfile rebuilds both recorded keys:
			// mcp--svc__prod--readfile and mcp--svc--prod__readfile. Two
			// pairs, no safe pick.
			buildMcpToolName("svc__prod", "readfile")
			buildMcpToolName("svc", "prod__readfile")
			expect(parseMcpToolName("mcp__svc__prod__readfile")).toBeNull()
		})

		it("a key recorded for two pairs refuses its echoed name instead of the legacy split", () => {
			// Regression evidence (CR pre-merge check, PR 2669): two builds
			// whose tool names sanitize to one wire form conflict on one key.
			// The echo-binding refusal (isMcpToolEchoAmbiguous) refuses the
			// echoed name; removing it lets the legacy split return a pair no
			// safe resolution backs.
			buildMcpToolName("svc__prod", "readfile")
			buildMcpToolName("svc__prod", "read.file")
			expect(parseMcpToolName("mcp__svc__prod__readfile")).toBeNull()
		})

		it("an echo shared at an underscore boundary resolves to nothing", () => {
			// CR thread 4713678648: "svc_" + separator and separator + "_ping"
			// both echo as mcp__svc___ping. The separator overlaps the names'
			// own underscore, so no split of the echo recovers the recorded
			// keys: mcp--svc_--ping and mcp--svc--_ping. Two pairs bind one
			// echoed name, and the parse must refuse it instead of handing
			// back the one pair the normalized form happens to hit.
			buildMcpToolName("svc_", "ping")
			buildMcpToolName("svc", "_ping")
			expect(parseMcpToolName("mcp__svc___ping")).toBeNull()
		})

		it("one recording at an underscore boundary still resolves through its echo", () => {
			// With a single record the echo is unambiguous, so it resolves to
			// the recorded pair even though the echo overlaps the server's own
			// underscore. Both canonical names also keep resolving through
			// their exact wire forms once the second scope records.
			buildMcpToolName("svc_", "ping")
			expect(parseMcpToolName("mcp__svc___ping")).toStrictEqual({
				serverName: "svc_",
				toolName: "ping",
			})
			buildMcpToolName("svc", "_ping")
			expect(parseMcpToolName("mcp--svc_--ping")).toStrictEqual({ serverName: "svc_", toolName: "ping" })
			expect(parseMcpToolName("mcp--svc--_ping")).toStrictEqual({ serverName: "svc", toolName: "_ping" })
		})

		it("an echo that also rewrites hyphens resolves a hyphenated name's pair", () => {
			// CR thread 4747545523: a model that rewrites EVERY hyphen to an
			// underscore sends mcp__svc___tool for the built
			// mcp--svc---tool (a server name ending in "-"; the separator's
			// two hyphens plus the name's own hyphen). The echo key folds "-"
			// into "_", so record and lookup land on the same key instead of
			// the echo missing the ledger and the legacy split splitting
			// "svc" wrong.
			const functionName = buildMcpToolName("svc-", "tool")
			expect(functionName).toBe("mcp--svc---tool")
			expect(parseMcpToolName("mcp__svc___tool")).toStrictEqual({
				serverName: "svc-",
				toolName: "tool",
			})
		})

		it("two hyphenated names sharing one folded echo key refuse their echo", () => {
			// The fold makes echo matching treat "-" and "_" as equal, so two
			// names that differ only in that character share one key:
			// mcp--my-server--get-user and mcp--my_server--get-user both fold
			// to mcp__my_server__get_user. Two pairs behind one echo must
			// refuse, exactly like an underscore-boundary collision.
			buildMcpToolName("my-server", "get-user")
			buildMcpToolName("my_server", "get-user")
			expect(parseMcpToolName("mcp__my_server__get_user")).toBeNull()
		})

		it("a canonical hyphenated name keeps resolving while its folded echo refuses", () => {
			// The refusal covers the echo form only: each canonical name has
			// exactly one recorded pair, so both keep resolving exactly.
			buildMcpToolName("my-server", "get-user")
			buildMcpToolName("my_server", "get-user")
			expect(parseMcpToolName("mcp--my-server--get-user")).toStrictEqual({
				serverName: "my-server",
				toolName: "get-user",
			})
			expect(parseMcpToolName("mcp--my_server--get-user")).toStrictEqual({
				serverName: "my_server",
				toolName: "get-user",
			})
		})

		it("an echo of a shape no build ever produced keeps the legacy split", () => {
			// No build recorded a key whose echo matches this shape, so the
			// echo lookups miss and the split decides (the enumeration bound
			// is gone since the echo index replaced the candidate loop, CR
			// thread 4747545517).
			const echoed = "mcp__a__b__c__d__e__f__g__h"
			expect(parseMcpToolName(echoed)).toStrictEqual({
				serverName: "a",
				toolName: "b--c--d--e--f--g--h",
			})
		})
	})

	describe("unrecorded names keep the legacy behavior", () => {
		it("splits a name no build ever produced", () => {
			expect(parseMcpToolName("mcp--weather--get_forecast")).toStrictEqual({
				serverName: "weather",
				toolName: "get_forecast",
			})
		})

		it("still rejects malformed names", () => {
			expect(parseMcpToolName("mcp--")).toBeNull()
			expect(parseMcpToolName("mcp--server")).toBeNull()
			expect(parseMcpToolName("server--tool")).toBeNull()
		})

		it("clearMcpToolAliases drops every record and the split takes over", () => {
			const functionName = buildMcpToolName("a.b", "c.d")
			clearMcpToolAliases()
			expect(parseMcpToolName(functionName)).toStrictEqual({
				serverName: "ab",
				toolName: "cd",
			})
		})
	})

	describe("ledger invariants under randomized sequences", () => {
		// docs/architecture/tla/AGENTS.md asks for a property test over the
		// modeled invariants (CR thread 4747545588). A seeded PRNG drives
		// random advertise / new-scope / end-scope sequences; after every
		// step the model state (pairs by scope) predicts what the sink must
		// answer, and the implementation must agree. The checked rules are
		// the spec's ExactRoundTrip (a resolved pair was advertised under
		// that exact name), AmbiguousNamesRefuse (an ambiguous name
		// resolves to nothing), ActiveScopeResolves (one live pair resolves
		// to it), and the collapse rule behind both (one lifetime pair
		// survives scope ends; two lifetime pairs with none live refuse).
		// Exact built names only, so the oracle reads the exact key.
		function mulberry32(seed: number): () => number {
			let a = seed
			return () => {
				a |= 0
				a = (a + 0x6d2b79f5) | 0
				let t = Math.imul(a ^ (a >>> 15), 1 | a)
				t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
				return ((t ^ (t >>> 14)) >>> 0) / 4294967296
			}
		}

		const SERVERS = ["one.server", "oneserver", "svc", "svc_", "my.server"]
		const TOOLS = ["tool", "read.file", "readfile", "ping"]

		it("exact-key resolution matches the scope model over 200 random runs", () => {
			const rng = mulberry32(0x2338)
			const pick = <T>(items: T[]): T => items[Math.floor(rng() * items.length)]!

			for (let trial = 0; trial < 200; trial++) {
				clearMcpToolAliases()
				// Model state: function name -> pair -> scopes still holding it.
				const model = new Map<string, Map<string, Set<string>>>()
				// One generation is live from the start; builds advertise
				// under a live scope, the way getMcpServerTools does.
				const live = new Set<string>([createMcpToolAliasScope()])
				const built = new Set<string>()

				const check = (functionName: string) => {
					const byPair = model.get(functionName)
					const lifetime = byPair ? [...byPair.keys()] : []
					const activePairs = byPair
						? [...byPair.entries()].filter(([, scopes]) => scopes.size > 0).map(([pair]) => pair)
						: []
					const parsed = parseMcpToolName(functionName)
					const ctx = JSON.stringify({
						functionName,
						lifetime,
						activePairs,
						modelScopeSets: [...(model.get(functionName) ?? new Map()).entries()].map(([pair, scopes]) => [
							pair,
							[...scopes],
						]),
					})
					if (activePairs.length > 1) {
						// AmbiguousNamesRefuse: two live pairs refuse.
						expect(parsed, `CTX ${ctx}`).toBeNull()
						expect(isMcpToolNameAmbiguous(functionName), `CTX ${ctx}`).toBe(true)
					} else if (activePairs.length === 1) {
						// ActiveScopeResolves: the one live pair resolves to it.
						const [serverName, toolName] = JSON.parse(activePairs[0]!) as [string, string]
						expect(parsed, `CTX ${ctx}`).toStrictEqual({ serverName, toolName })
					} else if (lifetime.length > 1) {
						// Two lifetime pairs with every scope gone refuse.
						expect(parsed, `CTX ${ctx}`).toBeNull()
					} else if (lifetime.length === 1) {
						// ExactRoundTrip: the one lifetime pair still resolves,
						// and it is a pair an advertisement put under the name.
						const [serverName, toolName] = JSON.parse(lifetime[0]!) as [string, string]
						expect(parsed, `CTX ${ctx}`).toStrictEqual({ serverName, toolName })
					}
				}

				for (let step = 0; step < 40; step++) {
					const roll = rng()
					if (roll < 0.55 && live.size > 0) {
						// Advertise: build a random pair under a random live
						// scope. Builds always carry a live scope, like the
						// production callers do.
						const serverName = pick(SERVERS)
						const toolName = pick(TOOLS)
						const scope = pick([...live])
						const functionName = buildMcpToolName(serverName, toolName, scope)
						const pair = JSON.stringify([serverName, toolName])
						const byPair = model.get(functionName) ?? new Map<string, Set<string>>()
						const scopes = byPair.get(pair) ?? new Set<string>()
						scopes.add(scope)
						byPair.set(pair, scopes)
						model.set(functionName, byPair)
						built.add(functionName)
					} else if (roll < 0.75 || live.size === 0) {
						// NewScope: a fresh generation starts.
						live.add(createMcpToolAliasScope())
					} else {
						// EndScope: one live generation stops advertising; its
						// holds drop from the model, exactly like
						// endMcpToolAliasScope.
						const ended = pick([...live])
						endMcpToolAliasScope(ended)
						live.delete(ended)
						for (const byPair of model.values()) {
							for (const scopes of byPair.values()) {
								scopes.delete(ended)
							}
						}
					}
					for (const functionName of built) {
						check(functionName)
					}
				}
			}
		})
	})
})
