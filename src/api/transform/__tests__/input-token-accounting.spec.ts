import { inputTokenAccounting } from "../input-token-accounting"

describe("inputTokenAccounting", () => {
	it.each(["inclusive", "exclusive"] as const)("preserves reported zero for %s counters", (semantics) => {
		expect(inputTokenAccounting(semantics, 0, 0, 0)).toEqual({
			version: 1,
			semantics,
			input: 0,
			reads: 0,
			writes: 0,
		})
	})
	it.each([undefined, null, -1, NaN, Infinity, 0.5])("rejects missing or invalid counter %s", (value) => {
		expect(inputTokenAccounting("inclusive", value, 0, 0)).toBeUndefined()
		expect(inputTokenAccounting("inclusive", 10, value, 0)).toBeUndefined()
		expect(inputTokenAccounting("inclusive", 10, 0, value)).toBeUndefined()
	})
	it("validates inclusive totals and keeps exclusive cache counts separate", () => {
		expect(inputTokenAccounting("inclusive", 10, 8, 3)).toBeUndefined()
		expect(inputTokenAccounting("exclusive", 10, 8, 3)).toBeDefined()
		expect(inputTokenAccounting("inclusive", 10, 8, 2)).toBeDefined()
		expect(inputTokenAccounting("exclusive", Number.MAX_SAFE_INTEGER, 1, 0)).toBeUndefined()
	})
})
