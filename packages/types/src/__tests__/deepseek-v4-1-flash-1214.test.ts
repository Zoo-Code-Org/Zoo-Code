import { basetenModels, deepSeekModels, fireworksModels, opencodeGoModels } from "../providers/index.js"

describe("DeepSeek V4.1 Flash 1214 provider catalogs", () => {
	it("labels the first-party API model with the checkpoint name", () => {
		const model = deepSeekModels["deepseek-flash"]
		expect(model).toBeDefined()
		expect(model?.displayName).toBe("DeepSeek V4.1 Flash 1214")
		expect(model?.contextWindow).toBeGreaterThanOrEqual(1_000_000)
		expect(model?.description).toContain("DeepSeek-V4.1-Flash-1214")
	})

	it.each([
		["deepseek-v4-flash", deepSeekModels["deepseek-v4-flash"]],
		["deepseek-v4-flash-vision-exp", deepSeekModels["deepseek-v4-flash-vision-exp"]],
	])("documents that %s is served by V4.1-Flash-1214 at the Flash price", (_id, model) => {
		expect(model?.description).toContain("Legacy model name")
		expect(model?.description).toContain("DeepSeek-V4.1-Flash-1214")
		expect(model?.description).toContain("Flash price")
	})

	it.each([
		[
			"Fireworks AI",
			fireworksModels["accounts/fireworks/models/deepseek-v4p1-flash-1214"],
			{
				displayName: "DeepSeek V4.1 Flash 1214",
				maxTokens: 384_000,
				contextWindow: 1_048_576,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				inputPrice: 0.15,
				outputPrice: 0.6,
				cacheReadsPrice: 0.003,
			},
		],
		[
			"Baseten",
			basetenModels["deepseek-ai/DeepSeek-V4.1-Flash-1214"],
			{
				displayName: "DeepSeek V4.1 Flash 1214",
				maxTokens: 262_000,
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				inputPrice: 0.25,
				outputPrice: 1,
				cacheReadsPrice: 0.005,
			},
		],
		[
			"Baseten Fast",
			basetenModels["deepseek-ai/DeepSeek-V4.1-Flash-1214-Fast"],
			{
				displayName: "DeepSeek V4.1 Flash 1214 Fast",
				maxTokens: 262_000,
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				inputPrice: 0.5,
				outputPrice: 2,
				cacheReadsPrice: 0.01,
			},
		],
		[
			"OpenCode Go",
			opencodeGoModels["deepseek-v4.1-flash"],
			{
				displayName: "DeepSeek V4.1 Flash 1214",
				maxTokens: 384_000,
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				inputPrice: 0.3,
				outputPrice: 1.2,
				cacheReadsPrice: 0.006,
			},
		],
		[
			"OpenCode Go Fast",
			opencodeGoModels["deepseek-v4.1-flash-fast"],
			{
				displayName: "DeepSeek V4.1 Flash 1214 Fast",
				maxTokens: 384_000,
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				inputPrice: 0.6,
				outputPrice: 2.4,
				cacheReadsPrice: 0.012,
			},
		],
	])("retains the provider contract for %s", (_provider, model, expected) => {
		expect(model).toBeDefined()
		expect(model).toMatchObject(expected)
	})
})
