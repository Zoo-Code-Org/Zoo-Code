import { anthropicModels } from "../providers/anthropic.js"
import { xaiModels } from "../providers/xai.js"
import { getZAiModels } from "../providers/zai.js"

describe("provider catalog contracts", () => {
	it.each(["claude-opus-5-6", "claude-sonnet-5-6"] as const)("keeps the rates and capabilities for %s", (id) => {
		const model = anthropicModels[id]
		const isOpus = id === "claude-opus-5-6"
		expect(model).toMatchObject({
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: true,
			promptCacheTtlSupport: ["5m", "1h"],
			inputPrice: isOpus ? 4 : 2,
			outputPrice: isOpus ? 20 : 10,
			cacheWritesPrice: isOpus ? 5 : 2.5,
			cacheWritesPrice1h: isOpus ? 8 : 4,
			cacheReadsPrice: isOpus ? 0.2 : 0.1,
			// Both 5.6 models ship adaptive thinking only, like their 5.5 predecessors.
			supportsReasoningBinary: true,
			supportsTemperature: false,
		})
	})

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
})
