import { qwenCodeDefaultModelId, qwenCodeModels } from "../providers/qwen-code.js"

describe("qwen3-coder-next qwen-code catalog", () => {
	it("lists the experimental coding model with its 256k context window", () => {
		const model = qwenCodeModels["qwen3-coder-next"]
		expect(model).toBeDefined()
		expect(model?.maxTokens).toBe(65_536)
		expect(model?.contextWindow).toBe(262_144)
		expect(model?.supportsImages).toBe(false)
		expect(model?.supportsPromptCache).toBe(false)
		expect(model?.inputPrice).toBe(0)
		expect(model?.outputPrice).toBe(0)
		expect(model?.cacheWritesPrice).toBe(0)
		expect(model?.cacheReadsPrice).toBe(0)
	})

	it("keeps the subscription-billed pricing contract of the provider", () => {
		// The Qwen Code provider serves subscription (OAuth / Coding Plan) keys,
		// so every curated entry bills at $0 like qwen3-coder-plus.
		for (const info of Object.values(qwenCodeModels)) {
			expect(info.inputPrice).toBe(0)
			expect(info.outputPrice).toBe(0)
		}
	})

	it("keeps the default model unchanged", () => {
		expect(qwenCodeDefaultModelId).toBe("qwen3-coder-plus")
		expect(qwenCodeModels[qwenCodeDefaultModelId]).toBeDefined()
	})
})
