import { anthropicModels } from "../providers/anthropic.js"

describe("Claude 5.6 provider catalog", () => {
	it.each([
		[
			"claude-opus-5-6",
			{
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
			},
		],
		[
			"claude-sonnet-5-6",
			{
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
			},
		],
	])("exposes the documented limits and pricing for %s", (id, expected) => {
		// https://platform.claude.com/docs/en/models/opus-5-6/overview
		// https://platform.claude.com/docs/en/models/sonnet-5-6/overview
		expect(anthropicModels[id as keyof typeof anthropicModels]).toMatchObject(expected)
	})

	it("keeps the 5% cache-read multiplier documented for Opus 5.6 and Sonnet 5.6", () => {
		expect(anthropicModels["claude-opus-5-6"].cacheReadsPrice).toBe(
			anthropicModels["claude-opus-5-6"].inputPrice * 0.05,
		)
		expect(anthropicModels["claude-sonnet-5-6"].cacheReadsPrice).toBe(
			anthropicModels["claude-sonnet-5-6"].inputPrice * 0.05,
		)
	})

	it("keeps Sonnet 5 at its now-standard launch pricing after the intro period", () => {
		expect(anthropicModels["claude-sonnet-5"]).toMatchObject({
			inputPrice: 2.0,
			outputPrice: 10.0,
			cacheWritesPrice: 2.5,
			cacheWritesPrice1h: 4,
			cacheReadsPrice: 0.2,
		})
	})
})
