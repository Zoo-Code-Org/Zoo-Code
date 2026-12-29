import { qwenCodeDefaultModelId, qwenCodeModels } from "../providers/qwen-code.js"

describe("Qwen Code OAuth catalog", () => {
	it("exposes the coder-model alias with its 1M window and vision support", () => {
		const model = qwenCodeModels["coder-model"]
		expect(model).toBeDefined()
		expect(model?.maxTokens).toBe(65_536)
		expect(model?.contextWindow).toBe(1_000_000)
		expect(model?.supportsImages).toBe(true)
		expect(model?.supportsPromptCache).toBe(false)
		// OAuth usage is billed against the Qwen subscription, not per token.
		expect(model?.inputPrice).toBe(0)
		expect(model?.outputPrice).toBe(0)
		expect(model?.description).toContain("Qwen 3.7 Max")
	})

	it("defaults to the coder-model alias served by Qwen OAuth", () => {
		expect(qwenCodeDefaultModelId).toBe("coder-model")
	})

	it("keeps the legacy commercial coder entries", () => {
		expect(qwenCodeModels).toHaveProperty("qwen3-coder-plus")
		expect(qwenCodeModels).toHaveProperty("qwen3-coder-flash")
	})
})
