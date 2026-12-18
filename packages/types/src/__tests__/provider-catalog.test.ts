import { anthropicModels } from "../providers/anthropic.js"
import { openAiNativeModels } from "../providers/openai.js"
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

	it("offers FlashX Legal on the international API at the FlashX rates", () => {
		expect(getZAiModels("international_api")["glm-5.3-flashx-legal"]).toMatchObject({
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: ["low", "high", "max"],
			reasoningEffort: "max",
			preserveReasoning: true,
			inputPrice: 0.37,
			outputPrice: 1.25,
			cacheWritesPrice: 0,
			cacheReadsPrice: 0.075,
		})
	})

	it("keeps the current international GLM-5 rates", () => {
		expect(getZAiModels("international_api")["glm-5"]).toMatchObject({
			inputPrice: 1.0,
			outputPrice: 3.2,
			cacheReadsPrice: 0.2,
		})
	})

	it("keeps the verification-gated Mythos 5.2 catalog entry at Fable 5.2 rates", () => {
		expect(anthropicModels["claude-mythos-5-2"]).toMatchObject({
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: true,
			promptCacheTtlSupport: ["5m", "1h"],
			inputPrice: 8.0,
			outputPrice: 40.0,
			cacheWritesPrice: 10,
			cacheWritesPrice1h: 16,
			cacheReadsPrice: 0.2,
			supportsReasoningBinary: true,
			supportsTemperature: false,
		})
	})

	it("keeps the Daybreak-gated GPT-6 Cyber catalog entry with its long-context pricing", () => {
		expect(openAiNativeModels["gpt-6-cyber"]).toMatchObject({
			contextWindow: 1_050_000,
			supportsImages: true,
			supportsPromptCache: true,
			inputPrice: 20.0,
			outputPrice: 100.0,
			cacheWritesPrice: 25,
			cacheWritesPrice12h: 50,
			cacheReadsPrice: 2.0,
			longContextPricing: {
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 1.5,
				cacheWritesPriceMultiplier: 2,
				cacheReadsPriceMultiplier: 2,
			},
		})
	})
})
