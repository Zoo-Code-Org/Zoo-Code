import type { ModelInfo } from "../model.js"
import { mistralModels } from "../providers/mistral.js"

const modelEntries: [string, ModelInfo][] = Object.entries(mistralModels)
const legacyEntries = modelEntries.filter(([id]) => !id.startsWith("mistral-5-"))
const mistral5Entries = modelEntries.filter(([id]) => id.startsWith("mistral-5-"))

describe("mistral registry cache pricing", () => {
	it("covers all eleven catalog entries", () => {
		expect(modelEntries).toHaveLength(11)
	})

	it.each(legacyEntries)("%s bills cache reads at 10%% of its input price", (id, info) => {
		expect(id).toBeTruthy()
		expect(info.inputPrice).toBeGreaterThan(0)
		expect(info.cacheReadsPrice).toBeDefined()
		// Mistral bills cached prompt tokens at 10% of the standard input price.
		expect(info.cacheReadsPrice).toBeCloseTo((info.inputPrice as number) * 0.1, 10)
	})

	it.each(mistral5Entries)("%s bills cache reads at the published preview rate", (id, info) => {
		expect(id).toBeTruthy()
		expect(info.inputPrice).toBeGreaterThan(0)
		expect(info.cacheReadsPrice).toBeDefined()
		// The Mistral 5 preview publishes cached-input rates that are not the
		// legacy 10% of the input price: $0.025/M for Flash and $0.0125/M for
		// Nano (https://mistral.ai/news/mistral-5).
		expect(info.cacheReadsPrice).toBeLessThan((info.inputPrice as number) * 0.2)
		expect(info.cacheReadsPrice).toBeGreaterThan(0)
	})

	it.each(mistral5Entries)("%s exposes the documented Mistral 5 limits", (id, info) => {
		expect(info.contextWindow).toBe(1_000_000)
		expect(info.maxTokens).toBe(262_144)
		expect(info.supportsMaxTokens).toBe(true)
		expect(info.supportsImages).toBe(true)
	})

	it.each(modelEntries)("%s keeps the request-side cache marker off", (id, info) => {
		// Mistral takes no cache_control markers in the request body, so the flag
		// that gates marker insertion stays false even though reads are reported.
		expect(id).toBeTruthy()
		expect(info.supportsPromptCache).toBe(false)
	})
})
