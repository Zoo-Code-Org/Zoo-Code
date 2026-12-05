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

	it.each(["attachInitial", "search"] as const)("%s validates and floors limits", async (method) => {
		const router = ToolRouter.getInstance()
		for (const limit of [NaN, Infinity, -Infinity, -1, 0, 0.5]) {
			expect(await router[method]("search", tools, limit)).toEqual([])
		}
		expect(await router[method]("search", tools, 1.9)).toHaveLength(1)
		expect(await router[method]("search", tools, 2)).toHaveLength(2)
	})
})
