import { Bm25Ranker } from "../Bm25Ranker"
import { ToolRouter } from "../ToolRouter"
import type { ToolDoc } from "../types"
import { clearMcpToolAliases, recordMcpToolAlias } from "../../../utils/mcp-name-ledger"
import { parseMcpToolName } from "../../../utils/mcp-name"

const tools: ToolDoc[] = [
	{ serverName: "github", toolName: "issues", description: "search tickets" },
	{ serverName: "slack", toolName: "messages", description: "search messages" },
]

describe("ToolRouter", () => {
	afterEach(() => vi.restoreAllMocks())

	it("re-indexing releases the previous index's ledger records", async () => {
		// CR thread 4747545485: a future caller ranking a different tool set
		// must release the old set's records instead of accumulating
		// permanent cross-generation conflicts under one function name. The
		// invalidate path rotates the alias scope, so a colliding pair
		// advertised afterwards resolves to itself; with the records kept
		// live the shared name would stay ambiguous.
		clearMcpToolAliases()
		const router = ToolRouter.getInstance()
		let fireServerListChanged: (() => void) | undefined
		router.registerHub({
			onServerListChanged(listener) {
				fireServerListChanged = listener
				return { dispose: () => undefined }
			},
		})

		await router.search("tickets", tools, 1)

		// The old generation's records are live; a colliding record in the
		// SAME scope makes the shared function name ambiguous right now.
		recordMcpToolAlias("mcp--github--issues", "someone.else", "issues", router["aliasScopeId"])
		expect(parseMcpToolName("mcp--github--issues")).toBeNull()

		// The server list changed: the router re-indexes and rotates the
		// scope, releasing the old generation's records with it.
		fireServerListChanged?.()
		await router.search("tickets", tools, 1)

		// The old colliding pair died with the released scope; the fresh
		// index's own pair is the only live record and resolves.
		expect(parseMcpToolName("mcp--github--issues")).toStrictEqual({
			serverName: "github",
			toolName: "issues",
		})
		clearMcpToolAliases()
	})

	it("shares a process-wide singleton", () => {
		expect(ToolRouter.getInstance()).toBe(ToolRouter.getInstance())
	})

	it.each(["attachInitial", "search"] as const)("%s ranks only the supplied scope", async (method) => {
		const router = ToolRouter.getInstance()
		expect(await router[method]("tickets", tools, 1)).toEqual(["mcp--github--issues"])
		expect(await router[method]("tickets", [tools[1]], 1)).toEqual([])
		expect(await router[method]("search", tools, 1)).toHaveLength(1)
		expect(await router[method]("search", [], 5)).toEqual([])
		expect(await router[method]("search", tools, 0)).toEqual([])
	})

	it("reuses an index for equivalent arrays and snapshots mutable caller documents", async () => {
		const rank = vi.spyOn(Bm25Ranker.prototype, "rank")
		const router = ToolRouter.getInstance()
		const scope = tools.map((tool) => ({ ...tool }))
		await router.search("search", scope, 2)
		await router.search(
			"tickets",
			scope.map((tool) => ({ ...tool })),
			2,
		)
		const firstIndex = rank.mock.calls[0][1]
		expect(rank.mock.calls[1][1]).toBe(firstIndex)
		scope[0].description = "calendar"
		expect(await router.search("tickets", scope, 2)).toEqual([])
		expect(rank.mock.calls[2][1]).not.toBe(firstIndex)
		expect(firstIndex[0].description).toBe("search tickets")
	})

	it.each(["attachInitial", "search"] as const)(
		"%s skips blank queries before indexing or ranking",
		async (method) => {
			const router = ToolRouter.getInstance()
			expect(await router[method]("tickets", tools, 5)).toEqual(["mcp--github--issues"])
			const index = router["indexedTools"]
			const rank = vi.spyOn(Bm25Ranker.prototype, "rank")
			for (const query of ["", "   ", "\t\n"]) {
				expect(await router[method](query, [tools[1]], 5)).toEqual([])
				expect(router["indexedTools"]).toBe(index)
			}
			expect(rank).not.toHaveBeenCalled()
		},
	)

	it.each(["attachInitial", "search"] as const)("%s qualifies duplicate tool names by server", async (method) => {
		expect(
			await ToolRouter.getInstance()[method](
				"tickets",
				[
					{ serverName: "github", toolName: "issues", description: "tickets" },
					{ serverName: "jira", toolName: "issues", description: "tickets" },
				],
				2,
			),
		).toEqual(["mcp--github--issues", "mcp--jira--issues"])
	})

	it.each(["attachInitial", "search"] as const)("%s drops colliding canonical names before Top-K", async (method) => {
		const result = await ToolRouter.getInstance()[method](
			"tickets",
			[
				{ serverName: "a b", toolName: "t", description: "tickets" },
				{ serverName: "a_b", toolName: "t", description: "tickets" },
				{ serverName: "other", toolName: "u", description: "tickets" },
			],
			2,
		)
		expect(result).toHaveLength(2)
		expect(result).toEqual(expect.arrayContaining(["mcp--a_b--t", "mcp--other--u"]))
	})

	it.each(["attachInitial", "search"] as const)(
		"%s records only the dedup survivor of colliding canonical names",
		async (method) => {
			// CR thread 4802034468 finding 1: the build recorded a pair for
			// every entry before the dedup kept the first tool per name, so
			// the name the router still advertises carried two live pairs
			// and parseMcpToolName returned null for it.
			clearMcpToolAliases()
			const result = await ToolRouter.getInstance()[method](
				"read",
				[
					{ serverName: "svc", toolName: "read.file", description: "read files" },
					{ serverName: "svc", toolName: "readfile", description: "read files" },
				],
				1,
			)
			expect(result).toEqual(["mcp--svc--readfile"])
			expect(parseMcpToolName("mcp--svc--readfile")).toStrictEqual({
				serverName: "svc",
				toolName: "read.file",
			})
			clearMcpToolAliases()
		},
	)

	it("a content-key change without a server-list event releases the previous index's records", async () => {
		// CR thread 4802034468 finding 2: a changed scopedTools key replaced
		// the index but kept the alias scope, so the new generation's
		// colliding pair recorded under the old generation's live scope and
		// the shared name turned ambiguous without any server-list event.
		clearMcpToolAliases()
		const router = ToolRouter.getInstance()
		const first = await router.search(
			"tool",
			[{ serverName: "one.server", toolName: "tool", description: "read files" }],
			1,
		)
		expect(first).toEqual(["mcp--oneserver--tool"])
		// No server-list event fires between the searches: the new array's
		// content key changes on its own, and the colliding pair of the
		// second generation must still resolve.
		const second = await router.search(
			"tool",
			[{ serverName: "oneserver", toolName: "tool", description: "read files" }],
			1,
		)
		expect(second).toEqual(["mcp--oneserver--tool"])
		expect(parseMcpToolName("mcp--oneserver--tool")).toStrictEqual({
			serverName: "oneserver",
			toolName: "tool",
		})
		clearMcpToolAliases()
	})

	it("a rank that finishes after an invalidate does not record in the replacement scope", async () => {
		// CR thread 4802034480: search read this.aliasScopeId after the
		// rank await, so a rank that outlived its generation recorded the
		// old index's pair inside the replacement scope, where the new
		// generation's colliding pair made the shared name ambiguous until
		// the next server-list change.
		clearMcpToolAliases()
		const router = ToolRouter.getInstance()
		let fireServerListChanged: (() => void) | undefined
		router.registerHub({
			onServerListChanged(listener) {
				fireServerListChanged = listener
				return { dispose: () => undefined }
			},
		})
		const releases: Array<() => void> = []
		const held = [0, 1].map(
			() =>
				new Promise<void>((resolve) => {
					releases.push(resolve)
				}),
		)
		const rank = vi.spyOn(Bm25Ranker.prototype, "rank")
		rank.mockImplementation((_query: string, items: ToolDoc[]) => {
			const index = rank.mock.calls.length - 1
			// The search path awaits rank's return, so a thenable here holds
			// the rank open until the test releases it. Double cast: the
			// Ranker interface types rank as sync, the await accepts any
			// thenable.
			return held[index].then(() => items) as unknown as ToolDoc[]
		})

		const first = router.search(
			"tool",
			[{ serverName: "one.server", toolName: "tool", description: "read files" }],
			1,
		)
		fireServerListChanged?.()
		const second = router.search(
			"tool",
			[{ serverName: "oneserver", toolName: "tool", description: "read files" }],
			1,
		)
		releases[0]()
		const staleNames = await first
		expect(staleNames).toEqual(["mcp--oneserver--tool"])
		releases[1]()
		const names = await second
		expect(names).toEqual(["mcp--oneserver--tool"])
		expect(parseMcpToolName("mcp--oneserver--tool")).toStrictEqual({
			serverName: "oneserver",
			toolName: "tool",
		})
		rank.mockRestore()
		clearMcpToolAliases()
	})

	it("returned names resolve to their search's pair across random generations", async () => {
		// Property test per docs/architecture/tla/AGENTS.md rule 10, from
		// the ToolRouterIndexScope invariant sentences: whatever invalidates
		// and content-key switches happened before, every name a search
		// just returned must parse back to the pair that search's index
		// holds (OneLivePair, OneKeyPerScope, HoldInBuildScope).
		clearMcpToolAliases()
		const router = ToolRouter.getInstance()
		let fireServerListChanged: (() => void) | undefined
		router.registerHub({
			onServerListChanged(listener) {
				fireServerListChanged = listener
				return { dispose: () => undefined }
			},
		})
		const generations = [
			{
				pair: { serverName: "one.server", toolName: "tool" },
				tools: [
					{ serverName: "one.server", toolName: "tool", description: "alpha" },
					{ serverName: "misc", toolName: "probe", description: "beta" },
				],
			},
			{
				pair: { serverName: "oneserver", toolName: "tool" },
				tools: [
					{ serverName: "oneserver", toolName: "tool", description: "alpha" },
					{ serverName: "misc", toolName: "probe", description: "beta" },
				],
			},
		]
		let seed = 0x2f6e2b1
		const next = () => {
			seed = (seed * 1103515245 + 12345) % 2147483648
			return seed / 2147483648
		}
		for (let step = 0; step < 200; step++) {
			const generation = generations[next() < 0.5 ? 0 : 1]
			if (next() < 0.25) {
				fireServerListChanged?.()
			}
			const names = await router.search(
				"tool probe",
				generation.tools.map((tool) => ({ ...tool })),
				2,
			)
			expect(names).toHaveLength(2)
			expect(parseMcpToolName("mcp--oneserver--tool")).toStrictEqual(generation.pair)
			expect(parseMcpToolName("mcp--misc--probe")).toStrictEqual({ serverName: "misc", toolName: "probe" })
		}
		clearMcpToolAliases()
	})

	it.each(["attachInitial", "search"] as const)("%s validates and floors limits", async (method) => {
		const router = ToolRouter.getInstance()
		for (const limit of [NaN, Infinity, -Infinity, -1, 0, 0.5]) {
			expect(await router[method]("search", tools, limit)).toEqual([])
		}
		expect(await router[method]("search", tools, 1.9)).toHaveLength(1)
		expect(await router[method]("search", tools, 2)).toHaveLength(2)
	})
})
