import type { ModelInfo } from "../model.js"
import { mistralModels } from "../providers/mistral.js"

const modelEntries: [string, ModelInfo][] = Object.entries(mistralModels)

// Mistral 5 public-preview entries publish cached-input prices that deviate
// from the legacy 10%-of-input rule, so they are asserted exactly instead.
const mistral5ModelIds = ["mistral-5-flash", "mistral-5-nano"] as const
const legacyModelEntries = modelEntries.filter(
	([id]) => !mistral5ModelIds.includes(id as (typeof mistral5ModelIds)[number]),
)

describe("mistral registry cache pricing", () => {
	it("covers all catalog entries", () => {
		expect(modelEntries).toHaveLength(11)
	})

	it("contains the Mistral 5 public-preview entries", () => {
		for (const id of mistral5ModelIds) {
			expect(mistralModels[id]).toBeDefined()
		}
	})

	it.each(legacyModelEntries)("%s bills cache reads at 10%% of its input price", (id, info) => {
		expect(id).toBeTruthy()
		expect(info.inputPrice).toBeGreaterThan(0)
		expect(info.cacheReadsPrice).toBeDefined()
		// Mistral bills cached prompt tokens at 10% of the standard input price.
		expect(info.cacheReadsPrice).toBeCloseTo((info.inputPrice as number) * 0.1, 10)
	})

	it.each(modelEntries)("%s keeps the request-side cache marker off", (id, info) => {
		// Mistral takes no cache_control markers in the request body, so the flag
		// that gates marker insertion stays false even though reads are reported.
		expect(id).toBeTruthy()
		expect(info.supportsPromptCache).toBe(false)
	})

	it("keeps the Mistral 5 public-preview entries at their published cache prices", () => {
		// Published prices deviate from the legacy 10% rule
		// (https://docs.mistral.ai/models/mistral-5-flash/).
		expect(mistralModels["mistral-5-flash"]).toMatchObject({
			maxTokens: 262_144,
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: false,
			inputPrice: 0.21,
			outputPrice: 0.6,
			cacheReadsPrice: 0.025,
		})
		expect(mistralModels["mistral-5-nano"]).toMatchObject({
			maxTokens: 262_144,
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: false,
			inputPrice: 0.105,
			outputPrice: 0.3,
			cacheReadsPrice: 0.0125,
		})
	})
})
