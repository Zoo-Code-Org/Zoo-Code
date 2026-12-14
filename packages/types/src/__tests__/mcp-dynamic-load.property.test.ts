import { describe, expect, it } from "vitest"
import {
	DEFAULT_MCP_DYNAMIC_LOAD_INITIAL_K,
	DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_K,
	DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS,
	DEFAULT_MCP_DYNAMIC_LOAD_THRESHOLD,
	MCP_DYNAMIC_LOAD_KEYS,
	resolveMcpDynamicLoadSettings,
	type McpDynamicLoadKey,
} from "../mcp.js"

const invalid: unknown[] = [undefined, null, "2", {}, [], NaN, Infinity, -Infinity, -1, 0.5]
const inputs: unknown[] = [...invalid, 0, 1, 2, 50]
const settings: { key: McpDynamicLoadKey; valid: number[]; fallback: number }[] = [
	{ key: "mcp.dynamicLoad.threshold", valid: [0, 1, 2, 50], fallback: DEFAULT_MCP_DYNAMIC_LOAD_THRESHOLD },
	{ key: "mcp.dynamicLoad.initialK", valid: [1, 2, 50], fallback: DEFAULT_MCP_DYNAMIC_LOAD_INITIAL_K },
	{ key: "mcp.dynamicLoad.searchTurns", valid: [0, 1, 2, 50], fallback: DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_TURNS },
	{ key: "mcp.dynamicLoad.searchK", valid: [1, 2, 50], fallback: DEFAULT_MCP_DYNAMIC_LOAD_SEARCH_K },
]
const pairs = settings.flatMap(({ key: a }, index) => settings.slice(index + 1).map(({ key: b }) => [a, b] as const))

describe("MCP setting default invariant", () => {
	// Spec: McpToolSelectionLifecycle, SharedDefault. Each setting parses alone, so pairs cover every interaction.
	it.each(pairs)("resolves %s and %s consistently and remains stable across repeated readers", (a, b) => {
		expect(settings.map(({ key }) => key).sort()).toEqual([...MCP_DYNAMIC_LOAD_KEYS].sort())
		for (const x of inputs) {
			for (const y of inputs) {
				const values = { [a]: x, [b]: y }
				const resolved = resolveMcpDynamicLoadSettings(values)
				expect(resolved).toEqual(
					Object.fromEntries(
						settings.map(({ key, valid, fallback }) => {
							const value = values[key]
							return [key, typeof value === "number" && valid.includes(value) ? value : fallback]
						}),
					),
				)
				expect(resolveMcpDynamicLoadSettings(resolved)).toEqual(resolved)
			}
		}
	})
})
