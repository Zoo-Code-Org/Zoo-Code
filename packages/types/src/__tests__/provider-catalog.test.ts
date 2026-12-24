import { friendliModels } from "../providers/friendli.js"
import { xaiModels } from "../providers/xai.js"
import { getZAiModels } from "../providers/zai.js"

describe("provider catalog contracts", () => {
	it.each(["grok-4.6", "grok-4.7"] as const)("keeps the rates and capabilities for %s", (id) => {
		expect(xaiModels[id]).toMatchObject({
			maxTokens: 65_536,
			contextWindow: 500_000,
			supportsImages: true,
			supportsPromptCache: true,
			inputPrice: 2,
			outputPrice: 6,
			cacheReadsPrice: 0.5,
			cacheWritesPrice: 0.5,
			supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
			reasoningEffort: "high",
			longContextPricing: {
				thresholdTokens: 199_999,
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 2,
				cacheReadsPriceMultiplier: 2,
				cacheWritesPriceMultiplier: 2,
			},
		})
	})

	it("keeps the 2026 cached-input rates and long-context pricing for grok-4.5", () => {
		// https://docs.x.ai/developers/models/grok-4.5
		expect(xaiModels["grok-4.5"]).toMatchObject({
			maxTokens: 65_536,
			contextWindow: 500_000,
			supportsImages: true,
			supportsPromptCache: true,
			inputPrice: 2.0,
			outputPrice: 6.0,
			cacheReadsPrice: 0.3,
			cacheWritesPrice: 0.3,
			supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
			reasoningEffort: "high",
			longContextPricing: {
				thresholdTokens: 199_999,
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 2,
				cacheReadsPriceMultiplier: 2,
				cacheWritesPriceMultiplier: 2,
			},
		})
	})

	it("registers grok-4.3 with its 1M context, default-low reasoning, and long-context pricing", () => {
		// https://docs.x.ai/developers/models/grok-4.3
		expect(xaiModels["grok-4.3"]).toMatchObject({
			maxTokens: 65_536,
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: true,
			inputPrice: 1.25,
			outputPrice: 2.5,
			cacheReadsPrice: 0.2,
			cacheWritesPrice: 0.2,
			supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh"],
			reasoningEffort: "low",
			longContextPricing: {
				thresholdTokens: 199_999,
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 2,
				cacheReadsPriceMultiplier: 2,
				cacheWritesPriceMultiplier: 2,
			},
		})
	})

	it.each(["international_coding", "china_coding", "china_api"] as const)("does not offer FlashX on %s", (line) =>
		expect(getZAiModels(line)["glm-5.3-flashx"]).toBeUndefined(),
	)

	it("offers FlashX on the international API with its rates and capabilities", () => {
		expect(getZAiModels("international_api")["glm-5.3-flashx"]).toMatchObject({
			maxTokens: 131_072,
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: true,
			supportsMaxTokens: true,
			supportsReasoningEffort: ["low", "high", "max"],
			requiredReasoningEffort: true,
			reasoningEffort: "max",
			preserveReasoning: true,
			defaultTemperature: 1,
			inputPrice: 0.37,
			outputPrice: 1.25,
			cacheWritesPrice: 0,
			cacheReadsPrice: 0.075,
		})
	})

	it("keeps the updated international API rates for GLM-5", () => {
		// https://docs.z.ai/guides/overview/pricing
		expect(getZAiModels("international_api")["glm-5"]).toMatchObject({
			inputPrice: 1.0,
			outputPrice: 3.2,
			cacheWritesPrice: 0,
			cacheReadsPrice: 0.2,
		})
	})

	it("registers the newly listed Friendli Gemma 4 entry with its catalog rates", () => {
		// https://friendli.ai/api/public/model-apis · https://deepmind.google/models/gemma/
		expect(friendliModels["google/gemma-4-31B-it"]).toMatchObject({
			contextWindow: 262_144,
			supportsImages: true,
			supportsPromptCache: false,
			inputPrice: 0.14,
			outputPrice: 0.4,
		})
		// The catalog documents no cached-input price and no output-token cap.
		expect("maxTokens" in friendliModels["google/gemma-4-31B-it"]).toBe(false)
		expect("cacheReadsPrice" in friendliModels["google/gemma-4-31B-it"]).toBe(false)
	})
})
