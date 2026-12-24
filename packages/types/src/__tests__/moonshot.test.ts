import type { ModelInfo } from "../model.js"
import { MOONSHOT_DEFAULT_TEMPERATURE, moonshotDefaultModelId, moonshotModels } from "../providers/moonshot.js"

const modelEntries: [string, ModelInfo][] = Object.entries(moonshotModels)
const modelInfos: ModelInfo[] = Object.values(moonshotModels)

describe("moonshot registry", () => {
	describe("moonshotModels registry invariants", () => {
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

		it("models with an array supportsReasoningEffort expose a non-empty allow-list", () => {
			for (const info of modelInfos) {
				if (Array.isArray(info.supportsReasoningEffort)) {
					expect(info.supportsReasoningEffort.length).toBeGreaterThan(0)
				}
			}
		})

		it("every entry declares a reasoningEffort that is covered by its allow-list", () => {
			for (const info of modelInfos) {
				if (Array.isArray(info.supportsReasoningEffort) && info.reasoningEffort !== undefined) {
					expect(info.supportsReasoningEffort).toContain(info.reasoningEffort)
				}
			}
		})
	})

	describe("kimi-k3", () => {
		it("exposes always-on reasoning with effort allow-list and reasoning preservation", () => {
			const info = moonshotModels["kimi-k3"]
			expect(info).toBeDefined()
			expect(info.maxTokens).toBe(131_072)
			expect(info.contextWindow).toBe(1_048_576)
			expect(info.supportsImages).toBe(true)
			expect(info.supportsPromptCache).toBe(true)
			expect(info.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(info.reasoningEffort).toBe("max")
			expect(info.preserveReasoning).toBe(true)
			expect(info.defaultTemperature).toBe(1.0)
			expect(info.inputPrice).toBe(3.0)
			expect(info.outputPrice).toBe(15.0)
			expect(info.cacheWritesPrice).toBe(3.0)
			expect(info.cacheWritesPrice1h).toBe(6.0)
			expect(info.cacheReadsPrice).toBe(0.3)
		})
	})

	describe("kimi-k3.1-pro", () => {
		it("exposes the flagship 1M context, TTL cache pricing, and always-on reasoning", () => {
			const info = moonshotModels["kimi-k3.1-pro"]
			expect(info).toBeDefined()
			expect(info.maxTokens).toBe(131_072)
			expect(info.contextWindow).toBe(1_048_576)
			expect(info.supportsImages).toBe(true)
			expect(info.supportsPromptCache).toBe(true)
			expect(info.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(info.reasoningEffort).toBe("max")
			expect(info.preserveReasoning).toBe(true)
			expect(info.defaultTemperature).toBe(1.0)
			expect(info.inputPrice).toBe(2.0)
			expect(info.outputPrice).toBe(10.0)
			expect(info.cacheWritesPrice).toBe(2.0)
			expect(info.cacheWritesPrice1h).toBe(4.0)
			expect(info.cacheReadsPrice).toBe(0.2)
		})
	})

	describe("kimi-k3.1-pro-highspeed", () => {
		it("prices the high-speed variant at 2x the standard rates with the same cache-read price", () => {
			const info = moonshotModels["kimi-k3.1-pro-highspeed"]
			expect(info).toBeDefined()
			expect(info.maxTokens).toBe(131_072)
			expect(info.contextWindow).toBe(1_048_576)
			expect(info.supportsImages).toBe(true)
			expect(info.supportsPromptCache).toBe(true)
			expect(info.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(info.reasoningEffort).toBe("max")
			expect(info.preserveReasoning).toBe(true)
			expect(info.defaultTemperature).toBe(1.0)
			expect(info.inputPrice).toBe(4.0)
			expect(info.outputPrice).toBe(20.0)
			expect(info.cacheWritesPrice).toBe(4.0)
			expect(info.cacheWritesPrice1h).toBe(8.0)
			expect(info.cacheReadsPrice).toBe(0.2)
		})
	})

	describe("defaults", () => {
		it("the default model id is a curated registry entry", () => {
			expect(moonshotDefaultModelId).toBe("kimi-k3.1-pro")
			expect(moonshotModels[moonshotDefaultModelId]).toBeDefined()
		})

		it("exposes a deterministic default temperature", () => {
			expect(MOONSHOT_DEFAULT_TEMPERATURE).toBe(0.6)
		})
	})

	describe("kimi-k3.2-flash", () => {
		it("exposes the Flash model's limits, pricing, and reasoning allow-list", () => {
			// https://platform.kimi.ai/docs/guide/kimi-k3-2-flash-quickstart
			const info = moonshotModels["kimi-k3.2-flash"]
			expect(info).toBeDefined()
			expect(info.maxTokens).toBe(131_072)
			expect(info.contextWindow).toBe(1_048_576)
			expect(info.supportsImages).toBe(true)
			expect(info.supportsPromptCache).toBe(true)
			expect(info.supportsReasoningEffort).toEqual(["low", "medium", "high", "xhigh", "max"])
			expect(info.reasoningEffort).toBe("max")
			expect(info.preserveReasoning).toBe(true)
			expect(info.defaultTemperature).toBe(1.0)
			expect(info.inputPrice).toBe(0.3)
			expect(info.outputPrice).toBe(1.2)
			expect(info.cacheWritesPrice).toBe(0.3)
			expect(info.cacheWritesPrice1h).toBe(0.6)
			expect(info.cacheReadsPrice).toBe(0.006)
			expect(info.description).toContain("Flash")
		})

		it("keeps the K3-series cache-write structure of the 5m and 1h TTL tiers", () => {
			for (const id of ["kimi-k3.2-flash", "kimi-k3.1-pro", "kimi-k3"] as const) {
				const info = moonshotModels[id]
				expect(info.cacheWritesPrice).toBeDefined()
				expect(info.cacheWritesPrice1h).toBe((info.cacheWritesPrice ?? 0) * 2)
			}
		})
	})

	describe("kimi-k2 retirement", () => {
		const k2ModelIds = Object.keys(moonshotModels).filter((id) => id.startsWith("kimi-k2"))

		it("marks every K2-series entry as deprecated ahead of Moonshot's end-of-December 2026 retirement", () => {
			expect(k2ModelIds.length).toBeGreaterThan(0)
			for (const id of k2ModelIds) {
				const info = moonshotModels[id as keyof typeof moonshotModels] as ModelInfo
				expect(info.deprecated).toBe(true)
			}
		})

		it("keeps K3-series entries selectable", () => {
			for (const id of Object.keys(moonshotModels).filter((id) => id.startsWith("kimi-k3"))) {
				const info = moonshotModels[id as keyof typeof moonshotModels] as ModelInfo
				expect(info.deprecated).toBeFalsy()
			}
		})
	})
})
