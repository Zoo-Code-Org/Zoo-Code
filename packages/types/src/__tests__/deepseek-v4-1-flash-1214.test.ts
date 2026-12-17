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
			{ inputPrice: 0.15, outputPrice: 0.6, cacheReadsPrice: 0.003 },
		],
		[
			"Baseten",
			basetenModels["deepseek-ai/DeepSeek-V4.1-Flash-1214"],
			{ inputPrice: 0.3, outputPrice: 1.2, cacheReadsPrice: 0.007 },
		],
		[
			"Baseten Fast",
			basetenModels["deepseek-ai/DeepSeek-V4.1-Flash-1214-Fast"],
			{ inputPrice: 0.6, outputPrice: 2.4, cacheReadsPrice: 0.014 },
		],
		[
			"OpenCode Go",
			opencodeGoModels["deepseek-v4.1-flash"],
			{ inputPrice: 0.3, outputPrice: 1.2, cacheReadsPrice: 0.006 },
		],
		[
			"OpenCode Go Fast",
			opencodeGoModels["deepseek-v4.1-flash-fast"],
			{ inputPrice: 0.6, outputPrice: 2.4, cacheReadsPrice: 0.012 },
		],
	])("publishes provider-specific V4.1 Flash 1214 pricing for %s", (_provider, model, pricing) => {
		expect(model).toBeDefined()
		expect(model?.contextWindow).toBeGreaterThanOrEqual(1_000_000)
		expect(model?.supportsImages).toBe(true)
		expect(model).toMatchObject(pricing)
	})

	it("exposes the peak rates of the first-party API for deepseek-flash", () => {
		expect(deepSeekModels["deepseek-flash"]).toMatchObject({
			outputPrice: 1.2,
			cacheWritesPrice: 0.3,
			cacheReadsPrice: 0.006,
		})
	})
})
