import { providerIdentifiers } from "../provider-identifiers.js"
import { getModelId } from "../provider-settings.js"
import { isLiteLLMPreserveReasoningModel } from "../providers/lite-llm.js"
import { mimoDefaultModelId, mimoModels } from "../providers/mimo.js"

describe("MiMo V2.6 provider catalog", () => {
	it.each([
		[
			"mimo-v2.6-pro",
			{
				maxTokens: 131_072,
				contextWindow: 1_048_576,
				supportsImages: true,
				supportsPromptCache: false,
				preserveReasoning: true,
				inputPrice: 0.435,
				outputPrice: 0.87,
				cacheReadsPrice: 0.0036,
				cacheWritesPrice: 0,
			},
		],
		[
			"mimo-v2.6-flash",
			{
				maxTokens: 131_072,
				contextWindow: 1_048_576,
				supportsImages: true,
				supportsPromptCache: false,
				preserveReasoning: true,
				inputPrice: 0.14,
				outputPrice: 0.28,
				cacheReadsPrice: 0.0028,
				cacheWritesPrice: 0,
			},
		],
		[
			"mimo-v2.6-pro-ultraspeed",
			{
				maxTokens: 131_072,
				contextWindow: 1_048_576,
				supportsImages: true,
				supportsPromptCache: false,
				preserveReasoning: true,
				inputPrice: 4.35,
				outputPrice: 8.7,
				cacheReadsPrice: 0.036,
				cacheWritesPrice: 0,
			},
		],
	])("exposes the documented limits and overseas pricing for %s", (id, expected) => {
		const model = mimoModels[id as keyof typeof mimoModels]
		expect(model).toBeDefined()
		expect(model).toMatchObject(expected)
		expect(model).not.toHaveProperty("longContextPricing")
		expect(model?.description).toContain("V2.6")
	})

	it("defaults to mimo-v2.6-pro", () => {
		expect(mimoDefaultModelId).toBe("mimo-v2.6-pro")
	})

	it("drops the V2.5 entries retired by Xiaomi on Oct 21, 2026", () => {
		expect(mimoModels).not.toHaveProperty("mimo-v2.5-pro")
		expect(mimoModels).not.toHaveProperty("mimo-v2.5")
	})
})

it.each(["mimo-v2.5", "mimo-v2.5-pro", "mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.6-pro-ultraspeed"])(
	"preserves LiteLLM reasoning for MiMo model %s",
	(id) => {
		expect(isLiteLLMPreserveReasoningModel(id)).toBe(true)
		expect(isLiteLLMPreserveReasoningModel(`xiaomi/${id}`)).toBe(true)
	},
)

it.each([
	["mimo-v2.5-pro", "mimo-v2.6-pro"],
	["mimo-v2.5", "mimo-v2.6-flash"],
	["mimo-v2.6-pro-ultraspeed", "mimo-v2.6-pro-ultraspeed"],
	["custom-model", "custom-model"],
	[undefined, undefined],
])("resolves the configured MiMo model ID %s", (apiModelId, expected) => {
	expect(getModelId({ apiProvider: providerIdentifiers.mimo, apiModelId })).toBe(expected)
})
