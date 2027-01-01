import { friendliModels } from "../providers/friendli.js"
import { xaiModels } from "../providers/xai.js"
import { getZAiModels } from "../providers/zai.js"

describe("provider catalog contracts", () => {
	it.each([
		[
			"zai-org/GLM-5.4",
			{
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				inputPrice: 1.4,
				outputPrice: 4.4,
				cacheWritesPrice: 0,
				cacheReadsPrice: 0.26,
			},
		],
		[
			"zai-org/GLM-5.3",
			{
				contextWindow: 1_000_000,
				supportsImages: false,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				inputPrice: 1.4,
				outputPrice: 4.4,
				cacheWritesPrice: 0,
				cacheReadsPrice: 0.26,
			},
		],
		[
			"zai-org/GLM-5.3-Flash",
			{
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				inputPrice: 0.15,
				outputPrice: 0.5,
				cacheWritesPrice: 0,
				cacheReadsPrice: 0.03,
			},
		],
	] as const)("keeps the Friendli rates and capabilities for %s", (id, expected) => {
		expect(friendliModels[id]).toMatchObject({
			...expected,
			maxTokens: 131_072,
			supportsReasoningEffort: ["minimal", "low", "medium", "high", "xhigh", "max"],
			reasoningEffort: "high",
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

	it.each(["international_coding", "china_coding", "china_api"] as const)(
		"does not offer the legal FlashX variant on %s",
		(line) => expect(getZAiModels(line)["glm-5.3-flashx-legal"]).toBeUndefined(),
	)

	it("offers the legal FlashX variant on the international API with its rates and capabilities", () => {
		expect(getZAiModels("international_api")["glm-5.3-flashx-legal"]).toMatchObject({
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
