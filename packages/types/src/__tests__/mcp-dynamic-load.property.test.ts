import { describe, expect, it } from "vitest"
import {
	DEFAULT_MCP_DYNAMIC_LOAD_INITIAL_K,
	DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_K,
	DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS,
	DEFAULT_MCP_DYNAMIC_LOAD_THRESHOLD,
	resolveMcpDynamicLoadSettings,
} from "../mcp.js"

const invalid: unknown[] = [undefined, null, "2", {}, [], NaN, Infinity, -Infinity, -1, 0.5]
const inputs: unknown[] = [...invalid, 0, 1, 2, 50]
const settings: { key: string; valid: number[]; fallback: number }[] = [
	{ key: "threshold", valid: [0, 1, 2, 50], fallback: DEFAULT_MCP_DYNAMIC_LOAD_THRESHOLD },
	{ key: "initialK", valid: [1, 2, 50], fallback: DEFAULT_MCP_DYNAMIC_LOAD_INITIAL_K },
	{ key: "searchTurns", valid: [0, 1, 2, 50], fallback: DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS },
	{ key: "searchK", valid: [1, 2, 50], fallback: DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_K },
]
const pairs = settings.flatMap((_, a) => settings.slice(a + 1).map((_, offset) => [a, a + 1 + offset] as const))

describe("MCP setting default invariant", () => {
	// Spec: McpToolSelectionLifecycle, SharedDefault. Each setting parses alone, so pairs cover every interaction.
	it.each(pairs)("resolves settings %i and %i consistently and remains stable across repeated readers", (a, b) => {
		for (const x of inputs) {
			for (const y of inputs) {
				const args: [unknown, unknown, unknown, unknown] = [undefined, undefined, undefined, undefined]
				args[a] = x
				args[b] = y
				const resolved = resolveMcpDynamicLoadSettings(...args)
				expect(resolved).toEqual(
					Object.fromEntries(
						settings.map(({ key, valid, fallback }, index) => {
							const value = args[index]
							return [key, typeof value === "number" && valid.includes(value) ? value : fallback]
						}),
					),
				)
				expect(
					resolveMcpDynamicLoadSettings(
						resolved.threshold,
						resolved.initialK,
						resolved.searchTurns,
						resolved.searchK,
					),
				).toEqual(resolved)
			}
		}
	})
})
