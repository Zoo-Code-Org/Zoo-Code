import type { ModelInfo } from "../model.js"
import { VERCEL_AI_GATEWAY_VISION_AND_TOOLS_MODELS } from "../providers/vercel-ai-gateway.js"
import { geminiModels } from "../providers/gemini.js"
import { vertexModels } from "../providers/vertex.js"

describe.each([
	["Gemini API", geminiModels["gemini-4-argon"]],
	["Vertex AI", vertexModels["gemini-4-argon"]],
])("Gemini 4 Argon on %s", (_provider, model) => {
	// https://cloud.google.com/gemini-enterprise-agent-platform/models/guides/gemini-4-argon
	it("exposes the documented limits, thinking levels, and post-intro pricing", () => {
		expect(model.maxTokens).toBe(65_536)
		expect(model.contextWindow).toBe(1_048_576)
		expect(model.supportsImages).toBe(true)
		// Implicit caching only; explicit context caching is unsupported.
		expect(model.supportsPromptCache).toBe(true)
		expect(model).not.toHaveProperty("cacheWritesPrice")
		// LOW, MEDIUM (default), HIGH; thinking_budget and MINIMAL error out.
		expect(model.supportsReasoningEffort).toEqual(["low", "medium", "high"])
		expect(model.reasoningEffort).toBe("medium")
		expect(model.supportsReasoningBudget).toBe(false)
		// The backend ignores temperature/top_p/top_k.
		expect(model.supportsTemperature).toBe(false)
		// Intro pricing ended Dec 1, 2026 (input $4 / output $20 / cache
		// $0.20 per 1M tokens), matching the Carbon rates that routed
		// requests on the Gemini API are billed at.
		expect(model.inputPrice).toBe(4.0)
		expect(model.outputPrice).toBe(20.0)
		expect(model.cacheReadsPrice).toBe(0.2)
	})
})

it("deprecates Gemini 4 Argon on the Gemini API, which routes to Carbon", () => {
	// https://aistudio.google.com/docs/models#all-gemini-4-models
	expect(geminiModels["gemini-4-argon"].deprecated).toBe(true)
})

it("keeps Gemini 4 Argon generally available on Vertex", () => {
	expect(vertexModels["gemini-4-argon"]).not.toHaveProperty("deprecated")
})

describe.each([
	["Gemini API", geminiModels["gemini-3.7-flash"]],
	["Vertex AI", vertexModels["gemini-3.7-flash"]],
])("Gemini 3.7 Flash on %s", (_provider, model) => {
	it("exposes the supported thinking levels and introductory cache storage price", () => {
		expect(model.supportsReasoningEffort).toEqual(["low", "medium", "high"])
		expect(model.cacheWritesPrice).toBe(0.5)
	})
})

describe.each([
	["gemini-3.5-flash-lite", geminiModels["gemini-3.5-flash-lite"]],
	["gemini-3.1-flash-lite", geminiModels["gemini-3.1-flash-lite"]],
])("Gemini 3.x Flash Lite model %s", (_modelId, model) => {
	it("is registered with the documented limits and multimodal support", () => {
		expect(model.maxTokens).toBe(65_536)
		expect(model.contextWindow).toBe(1_048_576)
		expect(model.supportsImages).toBe(true)
		expect(model.supportsPromptCache).toBe(true)
		expect(model.supportsReasoningBudget).toBe(false)
	})
})

it("exposes the documented thinking levels and pricing for Gemini 3.5 Flash Lite", () => {
	const model = geminiModels["gemini-3.5-flash-lite"]
	expect(model.supportsReasoningEffort).toEqual(["minimal", "low", "medium", "high"])
	// The documented API default is On (minimal):
	// https://ai.google.dev/gemini-api/docs/thinking
	expect(model.reasoningEffort).toBe("minimal")
	expect(model.inputPrice).toBe(0.3)
	expect(model.outputPrice).toBe(2.5)
	expect(model.cacheReadsPrice).toBe(0.03)
	expect(model.cacheWritesPrice).toBe(1.0)
})

it("exposes the documented thinking levels and pricing for Gemini 3.1 Flash Lite", () => {
	const model = geminiModels["gemini-3.1-flash-lite"]
	// https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/3-1-flash-lite
	// "choosing from minimal, low, medium, or high thinking levels"
	expect(model.supportsReasoningEffort).toEqual(["minimal", "low", "medium", "high"])
	// Lowest supported level, matching the cheap/free Flash Lite tier.
	expect(model.reasoningEffort).toBe("minimal")
	expect(model.inputPrice).toBe(0.25)
	expect(model.outputPrice).toBe(1.5)
	expect(model.cacheReadsPrice).toBe(0.025)
	expect(model.cacheWritesPrice).toBe(1.0)
})

const newGeminiModels = [
	{
		id: "gemini-3.8-flash",
		levels: ["low", "medium", "high"],
		price: [0.75, 3.75, 0.075],
		defaultLevel: "medium",
	},
	{
		id: "gemini-4-carbon",
		levels: ["low", "medium", "high"],
		price: [4, 20, 0.2],
		defaultLevel: "medium",
	},
	{
		id: "gemini-4-hydrogen",
		levels: ["low", "medium", "high", "xhigh"],
		price: [1.5, 7.5, 0.075],
		defaultLevel: "high",
	},
	{
		id: "gemini-4-neon",
		levels: ["low", "medium", "high", "xhigh"],
		price: [3, 15, 0.15],
		defaultLevel: "high",
	},
	{
		id: "gemini-helium",
		levels: ["minimal", "low", "medium", "high", "xhigh"],
		price: [1.5, 7.5, 0.075],
		defaultLevel: "high",
	},
]

describe.each([
	["Gemini API", geminiModels],
	["Vertex AI", vertexModels],
])("new Gemini models on %s", (_provider, catalog: Record<string, ModelInfo>) => {
	it.each(newGeminiModels)("registers available model $id", ({ id, levels, price, defaultLevel }) => {
		expect(catalog).toHaveProperty(id)
		const model = catalog[id]
		expect(model).toMatchObject({
			maxTokens: 65_536,
			contextWindow: 1_048_576,
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: levels,
			reasoningEffort: defaultLevel,
			supportsReasoningBudget: false,
			supportsTemperature: false,
			inputPrice: price[0],
			outputPrice: price[1],
			cacheReadsPrice: price[2],
		})
		expect(model).not.toHaveProperty("cacheWritesPrice")
	})
})

// Public catalog: https://ai-gateway.vercel.sh/v1/models
// gemini-helium is not yet listed on Vercel AI Gateway.
it.each(newGeminiModels.filter(({ id }) => id !== "gemini-helium"))(
	"keeps image and tool support for Gateway model $id",
	({ id }) => {
		expect(VERCEL_AI_GATEWAY_VISION_AND_TOOLS_MODELS.has(`google/${id}`)).toBe(true)
	},
)

it("keeps gemini-helium absent from the Gateway catalog until it is listed", () => {
	expect(VERCEL_AI_GATEWAY_VISION_AND_TOOLS_MODELS.has("google/gemini-helium")).toBe(false)
})
