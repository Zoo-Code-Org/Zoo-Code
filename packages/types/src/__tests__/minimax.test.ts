import type { ModelInfo } from "../model.js"
import { minimaxDefaultModelId, minimaxModels } from "../providers/minimax.js"

const modelEntries: [string, ModelInfo][] = Object.entries(minimaxModels)
const modelInfos: ModelInfo[] = Object.values(minimaxModels)

describe("minimax registry", () => {
	describe("minimaxModels registry invariants", () => {
		it("every entry has a positive maxTokens and contextWindow", () => {
			for (const [id, info] of modelEntries) {
				expect(info.maxTokens).toBeGreaterThan(0)
				expect(info.contextWindow).toBeGreaterThan(0)
				// Sanity: max output must not exceed the context window.
				expect(info.maxTokens).toBeLessThanOrEqual(info.contextWindow)
				void id
			}
		})

		it("every entry declares supportsImages and supportsPromptCache", () => {
			for (const info of modelInfos) {
				expect(typeof info.supportsImages).toBe("boolean")
				expect(typeof info.supportsPromptCache).toBe("boolean")
			}
		})

		it("M3 and newer entries declare reasoning preservation", () => {
			for (const [id, info] of modelEntries) {
				if (/^MiniMax-M[34]/.test(id)) {
					expect(info.preserveReasoning).toBe(true)
				}
			}
		})
	})

	describe("MiniMax-M4-Highspeed", () => {
		it("matches the MiniMax M4 capabilities at double the token rates", () => {
			const info = minimaxModels["MiniMax-M4-Highspeed"]
			expect(info).toBeDefined()
			expect(info.maxTokens).toBe(minimaxModels["MiniMax-M4"].maxTokens)
			expect(info.contextWindow).toBe(1_000_000)
			expect(info.supportsImages).toBe(true)
			expect(info.supportsPromptCache).toBe(true)
			expect(info.preserveReasoning).toBe(true)
			expect(info.inputPrice).toBe(1.6)
			expect(info.outputPrice).toBe(6.2)
			expect(info.cacheWritesPrice).toBe(1.6)
			expect(info.cacheReadsPrice).toBe(0.1)
		})
	})

	describe("MiniMax-M3.1-Flash", () => {
		it("exposes the multimodal 1M context flash tier with reasoning preservation", () => {
			const info = minimaxModels["MiniMax-M3.1-Flash"]
			expect(info).toBeDefined()
			expect(info.maxTokens).toBe(16_384)
			expect(info.contextWindow).toBe(1_000_000)
			expect(info.supportsImages).toBe(true)
			expect(info.supportsPromptCache).toBe(true)
			expect(info.preserveReasoning).toBe(true)
			expect(info.inputPrice).toBe(0.15)
			expect(info.outputPrice).toBe(0.6)
			expect(info.cacheWritesPrice).toBe(0.15)
			expect(info.cacheReadsPrice).toBe(0.015)
		})
	})

	describe("defaults", () => {
		it("the default model id is a curated registry entry", () => {
			expect(minimaxDefaultModelId).toBe("MiniMax-M3")
			expect(minimaxModels[minimaxDefaultModelId]).toBeDefined()
		})
	})

	describe("M2 series retirement", () => {
		it("marks every M2-series entry as deprecated now that MiniMax only lists M4, M4-Highspeed, M3.1-Flash, and legacy M3", () => {
			// https://platform.minimax.io/docs/guides/models-intro
			const m2ModelIds = Object.keys(minimaxModels).filter((id) => id.startsWith("MiniMax-M2"))

			expect(m2ModelIds.length).toBeGreaterThan(0)
			for (const id of m2ModelIds) {
				const info = minimaxModels[id as keyof typeof minimaxModels] as ModelInfo
				expect(info.deprecated, id).toBe(true)
			}
		})

		it("keeps M3 and M4 series entries selectable", () => {
			for (const id of Object.keys(minimaxModels).filter((id) => !id.startsWith("MiniMax-M2"))) {
				const info = minimaxModels[id as keyof typeof minimaxModels] as ModelInfo
				expect(info.deprecated, id).toBeFalsy()
			}
		})
	})
})
