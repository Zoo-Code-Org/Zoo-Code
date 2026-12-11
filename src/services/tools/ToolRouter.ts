import { createHash } from "node:crypto"
import { buildMcpToolName, computeMcpToolName } from "../../utils/mcp-name"
import { createMcpToolAliasScope, endMcpToolAliasScope } from "../../utils/mcp-name-ledger"
import type { McpHub } from "../mcp/McpHub"
import { createRanker } from "./index"
import type { Ranker, ToolDoc } from "./types"

/** Process-wide routing cache. Only caller-scoped tools are ever ranked. */
export class ToolRouter {
	private static instance: ToolRouter | undefined
	private ranker?: Ranker
	private indexedTools?: { key: string; scope: string; tools: ToolDoc[] }

	/**
	 * The ledger scope the ranked names advertise under. Re-indexing rotates
	 * it, so a future caller ranking a different tool set releases the old
	 * set's records instead of accumulating permanent cross-generation
	 * conflicts (CR thread 4747545485).
	 */
	private aliasScopeId = createMcpToolAliasScope()

	private constructor() {}

	static getInstance(): ToolRouter {
		return (this.instance ??= new ToolRouter())
	}

	/** The hub owns this subscription and disposes it with its other resources. */
	registerHub(hub: Pick<McpHub, "onServerListChanged">): { dispose(): void } {
		return hub.onServerListChanged(() => this.invalidate())
	}

	private invalidate(): void {
		this.indexedTools = undefined
		this.ranker = undefined
		const previousScope = this.aliasScopeId
		this.aliasScopeId = createMcpToolAliasScope()
		endMcpToolAliasScope(previousScope)
	}

	async attachInitial(taskText: string, scopedTools: ToolDoc[], k: number): Promise<string[]> {
		return this.search(taskText, scopedTools, k)
	}

	async search(query: string, scopedTools: ToolDoc[], k: number): Promise<string[]> {
		// Top-K requires a finite positive limit; fractional limits round down.
		if (scopedTools.length === 0 || !query.trim() || !Number.isFinite(k) || k < 1) {
			return []
		}

		// Content keys allow equivalent caller arrays to share the index while
		// keeping task scopes and changed tool descriptions isolated.
		const key = createHash("sha256").update(JSON.stringify(scopedTools)).digest("hex")
		if (this.indexedTools?.key !== key) {
			// A changed key replaces the index generation, so it also rotates
			// the alias scope: the previous generation's records release, and
			// a colliding pair of the new generation records in a scope where
			// they cannot turn its name ambiguous (CR thread 4802034468,
			// finding 2). invalidate() keeps its own rotation, so a
			// server-list change releases the records even before the next
			// search.
			const previousScope = this.aliasScopeId
			this.aliasScopeId = createMcpToolAliasScope()
			endMcpToolAliasScope(previousScope)

			// Canonical names can collide after sanitizing or truncating. Keep the
			// first tool per name before ranking so collisions do not use Top-K slots.
			// The keys are the pure computed names: recording a pair for an entry the
			// dedup drops would make the surviving tool's name ambiguous (CR thread
			// 4802034468, finding 1) - getMcpServerTools records the same way.
			const unique = new Map<string, ToolDoc>()
			for (const tool of scopedTools) {
				const name = computeMcpToolName(tool.serverName, tool.toolName)
				if (!unique.has(name)) {
					unique.set(name, { ...tool })
				}
			}
			this.indexedTools = { key, scope: this.aliasScopeId, tools: [...unique.values()] }
		}

		// Rank against the scope that built this index, captured before the
		// await: invalidate() can end that scope while rank() runs, and the
		// ledger refuses records under an ended scope, so a replaced index's
		// results never pollute the replacement scope (CR thread 4802034480).
		const buildScope = this.indexedTools.scope
		this.ranker ??= createRanker()
		const ranked = await this.ranker.rank(query, this.indexedTools.tools, Math.floor(k))
		return ranked.map((tool) => buildMcpToolName(tool.serverName, tool.toolName, buildScope))
	}
}
