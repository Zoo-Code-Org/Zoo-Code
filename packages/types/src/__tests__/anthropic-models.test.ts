import { anthropicModels } from "../providers/anthropic.js"

describe("anthropic models", () => {
	it("describes Claude Opus 5.6 with 1M context, TTL cache pricing, and adaptive thinking", () => {
		expect(anthropicModels["claude-opus-5-6"]).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: true,
			promptCacheTtlSupport: ["5m", "1h"],
			inputPrice: 4.0,
			outputPrice: 20.0,
			cacheWritesPrice: 5.0,
			cacheWritesPrice1h: 8,
			cacheReadsPrice: 0.2,
			supportsReasoningBinary: true,
			supportsTemperature: false,
		})
	})

	it("describes Claude Sonnet 5.6 with 1M context, TTL cache pricing, and adaptive thinking", () => {
		expect(anthropicModels["claude-sonnet-5-6"]).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 1_000_000,
			supportsImages: true,
			supportsPromptCache: true,
			promptCacheTtlSupport: ["5m", "1h"],
			inputPrice: 2.0,
			outputPrice: 10.0,
			cacheWritesPrice: 2.5,
			cacheWritesPrice1h: 4,
			cacheReadsPrice: 0.1,
			supportsReasoningBinary: true,
			supportsTemperature: false,
		})
	})
})
