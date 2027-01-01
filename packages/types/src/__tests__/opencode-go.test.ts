import {
	opencodeGoDefaultModelId,
	opencodeGoDefaultModelInfo,
	opencodeGoModels,
	OPENCODE_GO_DEFAULT_TEMPERATURE,
	OPENCODE_GO_ANTHROPIC_FORMAT_MODELS,
	OPENCODE_GO_RESPONSES_FORMAT_MODELS,
	isOpencodeGoAnthropicFormatModel,
	isOpencodeGoResponsesFormatModel,
	getOpencodeGoModelInfo,
	OPENCODE_GO_TEMPERATURE_REASONING_EFFORTS,
	opencodeGoResponsesSupportsTemperature,
} from "../providers/opencode-go.js"
import { reasoningEffortsExtended } from "../model.js"

describe("opencode-go registry", () => {
	const anthropicFormatModels = [
		"claude-haiku-5-5",
		"qwen4-max",
		"qwen3.8-max",
		"qwen3.8-flash",
		"qwen3.7-max",
		"qwen3.7-plus",
		"qwen3.6-plus",
		"minimax-m3",
		"minimax-m2.7",
		"minimax-m2.5",
	]
	const openaiFormatModels = [
		"glm-5",
		"glm-5.1",
		"glm-5.2",
		"glm-5.3",
		"glm-5.4",
		"kimi-k3.1-pro",
		"kimi-k3",
		"kimi-k2.5",
		"kimi-k2.6",
		"mimo-v2.5",
		"mimo-v2.5-pro",
		"mimo-v2.6-flash",
		"mimo-v2.6-pro",
		"deepseek-v4-pro",
		"deepseek-v4-flash",
		"deepseek-v4.1-flash",
		"deepseek-v4.1-flash-fast",
		"omen-alpha",
		"grok-4.5",
	]
	const responsesFormatModels = [
		"gpt-5.6-luna",
		"gpt-6-luna",
		"grok-4.6",
		"grok-4.7",
		"muse-spark-1.3-contributor",
		"muse-spark-1.2-contributor",
		"muse-ember-1.1",
		"subq-savant-1.4",
		"subq-savant-1.5",
	]

	describe("isOpencodeGoAnthropicFormatModel", () => {
		it("classifies Qwen and MiniMax models as Anthropic-format", () => {
			for (const id of anthropicFormatModels) {
				expect(isOpencodeGoAnthropicFormatModel(id)).toBe(true)
			}
		})

		it("classifies GLM/Kimi/MiMo/DeepSeek models as OpenAI-compatible", () => {
			for (const id of openaiFormatModels) {
				expect(isOpencodeGoAnthropicFormatModel(id)).toBe(false)
			}
		})

		it("defaults unknown model IDs to the OpenAI-compatible format", () => {
			expect(isOpencodeGoAnthropicFormatModel("some-future-model")).toBe(false)
			expect(isOpencodeGoAnthropicFormatModel("")).toBe(false)
		})
	})

	describe("getOpencodeGoModelInfo", () => {
		it("returns the native ModelInfo for a curated model", () => {
			const info = getOpencodeGoModelInfo("qwen3.7-max")
			expect(info).toBeDefined()
			expect(info?.maxTokens).toBe(65_536)
			expect(info?.contextWindow).toBe(1_000_000)
			expect(info?.supportsPromptCache).toBe(true)
		})

		it("returns undefined for an unknown model ID", () => {
			expect(getOpencodeGoModelInfo("not-a-real-go-model")).toBeUndefined()
		})

		it("kimi-k3 exposes always-on reasoning with effort allow-list and reasoning preservation", () => {
			const info = getOpencodeGoModelInfo("kimi-k3")
			expect(info).toBeDefined()
			expect(info?.maxTokens).toBe(131_072)
			expect(info?.contextWindow).toBe(1_048_576)
			expect(info?.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(info?.reasoningEffort).toBe("max")
			expect(info?.preserveReasoning).toBe(true)
			expect(info?.defaultTemperature).toBe(1.0)
			expect(info?.supportsPromptCache).toBe(true)
			expect(info?.supportsMaxTokens).toBe(true)
			expect(info?.supportsImages).toBe(false)
			expect(info?.inputPrice).toBe(3.0)
			expect(info?.outputPrice).toBe(15.0)
			expect(info?.cacheReadsPrice).toBe(0.3)
		})

		it("exposes current Qwen3.8 Max capabilities and Go pricing", () => {
			const info = getOpencodeGoModelInfo("qwen3.8-max")
			expect(info).toMatchObject({
				maxTokens: 131_072,
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				inputPrice: 2.0,
				outputPrice: 6.0,
				cacheReadsPrice: 0.25,
				cacheWritesPrice: 2.5,
			})
			expect(info?.preserveReasoning).toBeUndefined()
		})

		it("exposes Qwen4 Max capabilities and Go pricing", () => {
			const info = getOpencodeGoModelInfo("qwen4-max")
			expect(info).toMatchObject({
				maxTokens: 262_144,
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsMaxTokens: true,
				inputPrice: 1.5,
				outputPrice: 4.5,
				cacheReadsPrice: 0.075,
				cacheWritesPrice: 1.875,
			})
			expect(info?.supportsReasoningBinary).toBeUndefined()
			expect(info?.supportsReasoningBudget).toBeUndefined()
			expect(info?.preserveReasoning).toBeUndefined()
			// The gateway routes Qwen4 Max through the Anthropic Messages wire format.
			expect(isOpencodeGoAnthropicFormatModel("qwen4-max")).toBe(true)
		})

		it("glm-5.3 exposes its native context, pricing, and always-on reasoning levels", () => {
			const info = getOpencodeGoModelInfo("glm-5.3")
			expect(info).toBeDefined()
			expect(info?.maxTokens).toBe(131_072)
			expect(info?.contextWindow).toBe(1_000_000)
			expect(info?.supportsImages).toBe(false)
			expect(info?.supportsPromptCache).toBe(true)
			expect(info?.supportsMaxTokens).toBe(true)
			expect(info?.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(info?.reasoningEffort).toBe("max")
			expect(info?.preserveReasoning).toBe(true)
			expect(info?.inputPrice).toBe(1.4)
			expect(info?.outputPrice).toBe(4.4)
			expect(info?.cacheReadsPrice).toBe(0.26)
		})

		it("glm-5.4 exposes multimodal input and the shared GLM-5.3 capability set", () => {
			const info = getOpencodeGoModelInfo("glm-5.4")
			expect(info).toBeDefined()
			expect(info?.maxTokens).toBe(131_072)
			expect(info?.contextWindow).toBe(1_000_000)
			expect(info?.supportsImages).toBe(true)
			expect(info?.supportsPromptCache).toBe(true)
			expect(info?.supportsMaxTokens).toBe(true)
			expect(info?.supportsReasoningEffort).toEqual(["low", "high", "max"])
			expect(info?.reasoningEffort).toBe("max")
			expect(info?.preserveReasoning).toBe(true)
			expect(info?.defaultTemperature).toBe(1)
			expect(info?.inputPrice).toBe(1.4)
			expect(info?.outputPrice).toBe(4.4)
			expect(info?.cacheReadsPrice).toBe(0.26)
		})

		it("kimi-k3.2-flash mirrors the Moonshot vendor entry with flat TTL cache pricing", () => {
			const info = getOpencodeGoModelInfo("kimi-k3.2-flash")
			expect(info).toBeDefined()
			expect(info?.maxTokens).toBe(131_072)
			expect(info?.contextWindow).toBe(1_048_576)
			expect(info?.supportsImages).toBe(true)
			expect(info?.supportsPromptCache).toBe(true)
			expect(info?.supportsReasoningEffort).toEqual(["low", "medium", "high", "xhigh", "max"])
			expect(info?.reasoningEffort).toBe("max")
			expect(info?.preserveReasoning).toBe(true)
			expect(info?.defaultTemperature).toBe(1.0)
			expect(info?.inputPrice).toBe(0.3)
			expect(info?.outputPrice).toBe(1.2)
			expect(info?.cacheWritesPrice).toBe(0.3)
			expect(info?.cacheWritesPrice1h).toBe(0.6)
			expect(info?.cacheReadsPrice).toBe(0.006)
		})

		it("minimax-m4 exposes the vendor flagship capabilities and Go pricing", () => {
			const info = getOpencodeGoModelInfo("minimax-m4")
			expect(info).toMatchObject({
				maxTokens: 262_144,
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				preserveReasoning: true,
				supportsMaxTokens: true,
				supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
				reasoningEffort: "max",
				supportsTemperature: false,
				inputPrice: 0.8,
				outputPrice: 3.1,
				cacheReadsPrice: 0.05,
			})
			// M4's recommended Go route is chat completions, so it is not in the
			// Anthropic-format set and carries no client-side cache-write price.
			expect(isOpencodeGoAnthropicFormatModel("minimax-m4")).toBe(false)
			expect(info?.cacheWritesPrice).toBeUndefined()
		})

		it("claude-haiku-5-5 routes through the Anthropic Messages format with cache-write pricing", () => {
			const info = getOpencodeGoModelInfo("claude-haiku-5-5")
			expect(info).toMatchObject({
				maxTokens: 128_000,
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 0.1,
				outputPrice: 0.5,
				cacheWritesPrice: 0.125,
				cacheReadsPrice: 0.01,
				supportsReasoningBudget: true,
				supportsReasoningBinary: true,
				supportsTemperature: false,
			})
			expect(info?.promptCacheTtlSupport).toBeUndefined()
			expect(info?.cacheWritesPrice1h).toBeUndefined()
			expect(isOpencodeGoAnthropicFormatModel("claude-haiku-5-5")).toBe(true)
		})

		it("grok-4.7 routes through the Responses format with long-context pricing", () => {
			const info = getOpencodeGoModelInfo("grok-4.7")
			expect(info).toMatchObject({
				maxTokens: 500_000,
				contextWindow: 500_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsTemperature: false,
				supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
				reasoningEffort: "high",
				inputPrice: 2.0,
				outputPrice: 6.0,
				cacheReadsPrice: 0.5,
				longContextPricing: {
					thresholdTokens: 200_000,
					inputPriceMultiplier: 2,
					outputPriceMultiplier: 2,
					cacheReadsPriceMultiplier: 2,
				},
			})
			expect(isOpencodeGoResponsesFormatModel("grok-4.7")).toBe(true)
		})

		it("free contributor models are marked free with zero pricing", () => {
			for (const id of ["beam-contributor", "iceman-contributor-free"]) {
				const info = getOpencodeGoModelInfo(id)
				expect(info).toBeDefined()
				expect(info?.isFree).toBe(true)
				expect(info?.inputPrice).toBe(0)
				expect(info?.outputPrice).toBe(0)
			}
		})
	})

	describe("OPENCODE_GO_ANTHROPIC_FORMAT_MODELS", () => {
		it("contains exactly the Anthropic-format models", () => {
			expect([...OPENCODE_GO_ANTHROPIC_FORMAT_MODELS].sort()).toEqual([...anthropicFormatModels].sort())
		})

		// The PR description calls out that the format-routing set must stay in
		// sync with the Go model table — every routed model must have a native
		// registry entry so capability flags and pricing resolve correctly.
		it("every Anthropic-format model has a native registry entry", () => {
			for (const id of OPENCODE_GO_ANTHROPIC_FORMAT_MODELS) {
				expect(opencodeGoModels[id]).toBeDefined()
			}
		})
	})

	describe("OPENCODE_GO_RESPONSES_FORMAT_MODELS", () => {
		it("contains exactly the Responses-only models", () => {
			expect([...OPENCODE_GO_RESPONSES_FORMAT_MODELS].sort()).toEqual([...responsesFormatModels].sort())
		})

		it("classifies every Responses-only model as Responses-format", () => {
			for (const id of responsesFormatModels) {
				expect(isOpencodeGoResponsesFormatModel(id)).toBe(true)
			}
		})

		it("classifies Anthropic-format and OpenAI-compatible models as non-Responses-format", () => {
			for (const id of anthropicFormatModels) {
				expect(isOpencodeGoResponsesFormatModel(id)).toBe(false)
			}
			for (const id of openaiFormatModels) {
				expect(isOpencodeGoResponsesFormatModel(id)).toBe(false)
			}
		})

		it("defaults unknown model IDs to the OpenAI-compatible format", () => {
			expect(isOpencodeGoResponsesFormatModel("some-future-model")).toBe(false)
			expect(isOpencodeGoResponsesFormatModel("")).toBe(false)
		})

		it("curates gpt-5.6-luna with its Go Responses capabilities", () => {
			expect(getOpencodeGoModelInfo("gpt-5.6-luna")).toMatchObject({
				supportsMaxTokens: true,
				supportsTemperature: false,
				maxTokens: 128_000,
				contextWindow: 1_050_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
				reasoningEffort: "medium",
				inputPrice: 0.2,
				outputPrice: 1.2,
				cacheWritesPrice: 0.25,
				cacheReadsPrice: 0.02,
				longContextPricing: {
					thresholdTokens: 272_000,
					inputPriceMultiplier: 2,
					outputPriceMultiplier: 1.5,
					cacheWritesPriceMultiplier: 2,
					cacheReadsPriceMultiplier: 2,
				},
			})
		})

		it("curates gpt-6-luna with its documented Responses capabilities and pricing", () => {
			expect(getOpencodeGoModelInfo("gpt-6-luna")).toMatchObject({
				maxTokens: 128_000,
				supportsMaxTokens: true,
				supportsTemperature: false,
				contextWindow: 1_050_000,
				supportsImages: true,
				supportsPromptCache: true,
				supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
				reasoningEffort: "medium",
				inputPrice: 0.1,
				outputPrice: 0.5,
				cacheWritesPrice: 0.125,
				cacheReadsPrice: 0.01,
				longContextPricing: {
					thresholdTokens: 272_000,
					inputPriceMultiplier: 2,
					outputPriceMultiplier: 1.5,
					cacheWritesPriceMultiplier: 2,
					cacheReadsPriceMultiplier: 2,
				},
			})
		})

		it("is disjoint from the Anthropic-format set", () => {
			for (const id of OPENCODE_GO_RESPONSES_FORMAT_MODELS) {
				expect(OPENCODE_GO_ANTHROPIC_FORMAT_MODELS.has(id)).toBe(false)
			}
		})
	})

	describe("opencodeGoResponsesSupportsTemperature (Zoo-Code-Org/Zoo-Code#2055)", () => {
		const gptLunaModels = ["gpt-5.6-luna", "gpt-6-luna"]
		const alwaysSupportedModels = ["grok-4.6", "muse-spark-1.3-contributor", "muse-spark-1.2-contributor"]

		it.each(alwaysSupportedModels)("%s supports temperature for every effort and with none sent", (id) => {
			expect(getOpencodeGoModelInfo(id)?.supportsTemperature).toBe(true)
			expect(opencodeGoResponsesSupportsTemperature(id, undefined)).toBe(true)
			for (const effort of reasoningEffortsExtended) {
				expect(opencodeGoResponsesSupportsTemperature(id, effort)).toBe(true)
			}
		})

		it.each(gptLunaModels)("%s supports temperature only with reasoning effort none", (id) => {
			expect(getOpencodeGoModelInfo(id)?.supportsTemperature).toBe(false)
			expect(opencodeGoResponsesSupportsTemperature(id, "none")).toBe(true)
			for (const effort of reasoningEffortsExtended.filter((e) => e !== "none")) {
				expect(opencodeGoResponsesSupportsTemperature(id, effort)).toBe(false)
			}
			// No effort on the wire is not a verified configuration.
			expect(opencodeGoResponsesSupportsTemperature(id, undefined)).toBe(false)
		})

		it("lists only the GPT Luna models in the effort-conditional table", () => {
			expect(Object.keys(OPENCODE_GO_TEMPERATURE_REASONING_EFFORTS).sort()).toEqual(gptLunaModels)
		})

		it("lists only advertised efforts for Responses models in the effort-conditional table", () => {
			for (const [id, efforts] of Object.entries(OPENCODE_GO_TEMPERATURE_REASONING_EFFORTS)) {
				expect(isOpencodeGoResponsesFormatModel(id)).toBe(true)
				// The table overrides a baseline opt-out, so the model must declare one.
				expect(getOpencodeGoModelInfo(id)?.supportsTemperature).toBe(false)
				const advertised = getOpencodeGoModelInfo(id)?.supportsReasoningEffort
				expect(Array.isArray(advertised)).toBe(true)
				for (const effort of efforts) {
					expect(advertised).toContain(effort)
				}
			}
		})

		it("declares an explicit temperature capability for every Responses-format model", () => {
			for (const id of OPENCODE_GO_RESPONSES_FORMAT_MODELS) {
				expect(typeof getOpencodeGoModelInfo(id)?.supportsTemperature).toBe("boolean")
			}
		})

		it("returns false for unknown and non-Responses models", () => {
			expect(opencodeGoResponsesSupportsTemperature("some-future-model", "none")).toBe(false)
			// kimi-k2.6 declares supportsTemperature: true but is not a Responses model.
			expect(opencodeGoResponsesSupportsTemperature("kimi-k2.6", undefined)).toBe(false)
		})
	})

	describe("opencodeGoModels registry invariants", () => {
		it.each([
			{
				id: "glm-5.3-flash",
				expected: {
					maxTokens: 131_072,
					contextWindow: 1_000_000,
					supportsImages: true,
					supportsPromptCache: true,
					supportsMaxTokens: true,
					supportsReasoningEffort: ["low", "high", "max"],
					inputPrice: 0.15,
					outputPrice: 0.5,
					cacheReadsPrice: 0.03,
				},
			},
			{
				id: "kimi-k2.7-code",
				expected: {
					maxTokens: 262_144,
					contextWindow: 262_144,
					supportsImages: true,
					supportsPromptCache: true,
					supportsMaxTokens: true,
					inputPrice: 0.95,
					outputPrice: 4,
					cacheReadsPrice: 0.19,
				},
			},
			{
				id: "deepseek-v4.1-flash",
				expected: {
					maxTokens: 384_000,
					contextWindow: 1_000_000,
					supportsImages: true,
					supportsPromptCache: true,
					supportsMaxTokens: true,
					supportsReasoningEffort: ["disable", "low", "medium", "high", "xhigh", "max"],
					preserveReasoning: true,
					reasoningEffort: "high",
					inputPrice: 0.3,
					outputPrice: 1.2,
					cacheReadsPrice: 0.006,
				},
			},
			{
				id: "deepseek-v4.1-flash-fast",
				expected: {
					maxTokens: 384_000,
					contextWindow: 1_000_000,
					supportsImages: true,
					supportsPromptCache: true,
					supportsMaxTokens: true,
					supportsReasoningEffort: ["disable", "low", "medium", "high", "xhigh", "max"],
					preserveReasoning: true,
					reasoningEffort: "high",
					inputPrice: 0.6,
					outputPrice: 2.4,
					cacheReadsPrice: 0.012,
				},
			},
			{
				id: "longcat-2.0",
				expected: {
					maxTokens: 131_072,
					contextWindow: 1_000_000,
					supportsImages: false,
					supportsReasoningBinary: true,
					inputPrice: 0.3,
					outputPrice: 1.2,
					cacheReadsPrice: 0.006,
				},
			},
			{
				id: "mimo-v2-pro",
				expected: {
					maxTokens: 128_000,
					contextWindow: 1_048_576,
					supportsImages: false,
					supportsPromptCache: false,
					inputPrice: 1,
					outputPrice: 3,
					cacheReadsPrice: 0.2,
					longContextPricing: {
						thresholdTokens: 256_000,
						inputPriceMultiplier: 2,
						outputPriceMultiplier: 2,
						cacheReadsPriceMultiplier: 2,
					},
				},
			},
			{
				id: "mimo-v2-omni",
				expected: {
					maxTokens: 128_000,
					contextWindow: 262_144,
					supportsImages: true,
					supportsPromptCache: false,
					inputPrice: 0.4,
					outputPrice: 2,
					cacheReadsPrice: 0.08,
				},
			},
			{
				id: "mimo-v2.6-flash",
				expected: {
					maxTokens: 131_072,
					contextWindow: 1_048_576,
					supportsImages: true,
					supportsPromptCache: false,
					preserveReasoning: true,
					inputPrice: 0.14,
					outputPrice: 0.28,
					cacheReadsPrice: 0.0028,
				},
			},
			{
				id: "mimo-v2.6-pro",
				expected: {
					maxTokens: 131_072,
					contextWindow: 1_048_576,
					supportsImages: true,
					supportsPromptCache: false,
					preserveReasoning: true,
					inputPrice: 0.435,
					outputPrice: 0.87,
					cacheReadsPrice: 0.003625,
				},
			},
			{
				id: "qwen3.5-plus",
				expected: {
					maxTokens: 65_536,
					contextWindow: 262_144,
					supportsImages: true,
					supportsReasoningBudget: true,
					supportsReasoningBinary: true,
					inputPrice: 0.2,
					outputPrice: 1.2,
					cacheReadsPrice: 0.02,
					cacheWritesPrice: 0.25,
				},
			},
			{
				id: "qwen3.8-flash",
				expected: {
					maxTokens: 131_072,
					contextWindow: 1_000_000,
					supportsImages: true,
					supportsMaxTokens: true,
					supportsReasoningBudget: true,
					supportsReasoningBinary: true,
					inputPrice: 0.15,
					outputPrice: 0.47,
					cacheReadsPrice: 0.016,
					cacheWritesPrice: 0.2,
				},
			},
			{
				id: "deepseek-v4-flash-vision-exp",
				expected: {
					maxTokens: 384_000,
					contextWindow: 1_000_000,
					supportsImages: true,
					supportsReasoningEffort: ["disable", "low", "high", "max"],
					inputPrice: 0.44,
					outputPrice: 1.32,
					cacheReadsPrice: 0.014,
				},
			},
			{
				id: "hy4-preview",
				expected: {
					maxTokens: 64_000,
					contextWindow: 1_024_000,
					supportsImages: false,
					supportsReasoningEffort: ["disable", "high"],
					inputPrice: 0.834,
					outputPrice: 2.501,
					cacheReadsPrice: 0.042,
				},
			},
			...(["hy3", "hy3-preview"] as const).map((id) => ({
				id,
				expected: {
					maxTokens: 64_000,
					contextWindow: 256_000,
					supportsImages: false,
					supportsReasoningEffort: ["disable", "low", "high"],
					inputPrice: 0.14,
					outputPrice: 0.58,
					cacheReadsPrice: 0.035,
				},
			})),
			{
				id: "omen-alpha",
				expected: {
					maxTokens: 128_000,
					contextWindow: 500_000,
					supportsImages: true,
					supportsPromptCache: true,
					supportsMaxTokens: true,
					supportsReasoningEffort: ["low", "high"],
					reasoningEffort: "high",
					preserveReasoning: true,
					supportsTemperature: true,
					inputPrice: 0.2,
					outputPrice: 0.66,
					cacheReadsPrice: 0.04,
				},
			},
			{
				id: "grok-4.5",
				expected: {
					maxTokens: 500_000,
					contextWindow: 500_000,
					supportsImages: true,
					supportsReasoningEffort: ["low", "medium", "high"],
					inputPrice: 2,
					outputPrice: 6,
					cacheReadsPrice: 0.3,
					longContextPricing: {
						thresholdTokens: 200_000,
						inputPriceMultiplier: 2,
						outputPriceMultiplier: 2,
						cacheReadsPriceMultiplier: 2,
					},
				},
			},
			{
				id: "grok-4.6",
				expected: {
					maxTokens: 500_000,
					contextWindow: 500_000,
					supportsImages: true,
					supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
					inputPrice: 2,
					outputPrice: 6,
					cacheReadsPrice: 0.5,
					longContextPricing: {
						thresholdTokens: 200_000,
						inputPriceMultiplier: 2,
						outputPriceMultiplier: 2,
						cacheReadsPriceMultiplier: 2,
					},
				},
			},
			...(["muse-spark-1.3-contributor", "muse-spark-1.2-contributor"] as const).map((id) => ({
				id,
				expected: {
					reasoningEffort: "medium",
					maxTokens: 131_072,
					contextWindow: 1_048_576,
					supportsImages: true,
					supportsPromptCache: true,
					supportsMaxTokens: true,
					supportsReasoningEffort: ["minimal", "low", "medium", "high", "xhigh"],
					inputPrice: 0.1,
					outputPrice: 0.2,
					cacheReadsPrice: 0.002,
				},
			})),
			{
				id: "glm-5.3-fast",
				expected: {
					reasoningEffort: "max",
					preserveReasoning: true,
					maxTokens: 131_072,
					contextWindow: 1_000_000,
					supportsImages: false,
					supportsPromptCache: true,
					supportsReasoningEffort: ["low", "high", "max"],
					inputPrice: 2.8,
					outputPrice: 8.8,
					cacheReadsPrice: 0.52,
				},
			},
			{
				id: "kimi-k3.1-pro",
				expected: {
					maxTokens: 131_072,
					contextWindow: 1_048_576,
					supportsImages: true,
					supportsPromptCache: true,
					supportsMaxTokens: true,
					preserveReasoning: true,
					supportsReasoningEffort: ["low", "high", "max"],
					reasoningEffort: "max",
					inputPrice: 2,
					outputPrice: 10,
					cacheWritesPrice: 2,
					cacheReadsPrice: 0.2,
				},
			},
			{
				id: "kimi-k3.1-pro-fast",
				expected: {
					reasoningEffort: "max",
					preserveReasoning: true,
					maxTokens: 131_072,
					contextWindow: 1_048_576,
					supportsImages: true,
					supportsReasoningEffort: ["low", "high", "max"],
					inputPrice: 4.0,
					outputPrice: 20.0,
					cacheWritesPrice1h: 8.0,
					cacheReadsPrice: 0.4,
				},
			},
			{
				id: "minimax-m3.1-flash",
				expected: {
					maxTokens: 524_288,
					contextWindow: 1_000_000,
					supportsImages: true,
					supportsPromptCache: true,
					preserveReasoning: true,
					supportsMaxTokens: true,
					supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
					reasoningEffort: "max",
					inputPrice: 0.15,
					outputPrice: 0.6,
					cacheReadsPrice: 0.015,
				},
			},
			{
				id: "longcat-2.5",
				expected: {
					preserveReasoning: true,
					maxTokens: 262_144,
					contextWindow: 1_000_000,
					supportsImages: true,
					inputPrice: 0.3,
					outputPrice: 1.2,
					cacheReadsPrice: 0.006,
				},
			},
			{
				id: "hy4",
				expected: {
					reasoningEffort: "high",
					preserveReasoning: true,
					maxTokens: 65_536,
					contextWindow: 1_048_576,
					supportsImages: true,
					supportsReasoningEffort: ["none", "high"],
					inputPrice: 0.834,
					outputPrice: 2.501,
					cacheReadsPrice: 0.042,
				},
			},
			{
				id: "hy4-flash",
				expected: {
					reasoningEffort: "high",
					preserveReasoning: true,
					maxTokens: 65_536,
					contextWindow: 1_048_576,
					supportsImages: true,
					supportsReasoningEffort: ["none", "high"],
					inputPrice: 0.07,
					outputPrice: 0.281,
					cacheReadsPrice: 0.003,
				},
			},
			{
				id: "step-5",
				expected: {
					reasoningEffort: "high",
					preserveReasoning: true,
					maxTokens: 65_536,
					contextWindow: 1_000_000,
					supportsImages: true,
					supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
					inputPrice: 1.0,
					outputPrice: 2.7,
					cacheReadsPrice: 0.1,
				},
			},
			{
				id: "muse-ember-1.1",
				expected: {
					reasoningEffort: "medium",
					maxTokens: 270_000,
					contextWindow: 1_048_576,
					supportsImages: true,
					supportsTemperature: false,
					supportsReasoningEffort: ["minimal", "low", "medium", "high", "xhigh", "max"],
					inputPrice: 0.07,
					outputPrice: 0.35,
					cacheReadsPrice: 0.002,
				},
			},
			...(["subq-savant-1.4", "subq-savant-1.5"] as const).map((id) => ({
				id,
				expected: {
					reasoningEffort: "high",
					preserveReasoning: true,
					maxTokens: 4_194_304,
					contextWindow: 4_194_304,
					supportsImages: true,
					supportsTemperature: false,
					supportsReasoningEffort: ["low", "high", "max"],
					inputPrice: 0.1,
					outputPrice: 0.5,
					cacheReadsPrice: 0.01,
				},
			})),
			{
				id: "beam-contributor",
				expected: {
					preserveReasoning: true,
					maxTokens: 131_072,
					contextWindow: 1_048_576,
					supportsImages: false,
					supportsPromptCache: true,
					isFree: true,
					inputPrice: 0,
					outputPrice: 0,
				},
			},
			{
				id: "iceman-contributor-free",
				expected: {
					maxTokens: 131_072,
					contextWindow: 1_048_576,
					supportsImages: false,
					supportsPromptCache: false,
					isFree: true,
					inputPrice: 0,
					outputPrice: 0,
				},
			},
		])("keeps independently asserted metadata for $id", ({ id, expected }) => {
			const info = getOpencodeGoModelInfo(id)
			expect(info).toMatchObject(expected)
			if (id === "longcat-2.5" || id === "iceman-contributor-free") {
				expect(info?.supportsReasoningBinary).toBeUndefined()
			}
		})

		it("every entry has a positive maxTokens and contextWindow", () => {
			for (const [id, info] of Object.entries(opencodeGoModels)) {
				expect(info.maxTokens).toBeGreaterThan(0)
				expect(info.contextWindow).toBeGreaterThan(0)
				// Sanity: max output must not exceed the context window.
				expect(info.maxTokens).toBeLessThanOrEqual(info.contextWindow)
				void id
			}
		})

		it("every entry declares supportsImages", () => {
			for (const info of Object.values(opencodeGoModels)) {
				expect(typeof info.supportsImages).toBe("boolean")
			}
		})

		it("models with an array supportsReasoningEffort expose a non-empty allow-list", () => {
			for (const info of Object.values(opencodeGoModels)) {
				if (Array.isArray(info.supportsReasoningEffort)) {
					expect(info.supportsReasoningEffort.length).toBeGreaterThan(0)
				}
			}
		})

		it("every Anthropic-format model with prompt-cache injection declares a cacheWritesPrice", () => {
			// MiniMax/Qwen route through /v1/messages with client-side
			// cache_control breakpoints, so cache_creation_input_tokens are
			// reported and billed — each must carry a cacheWritesPrice or the
			// write cost is silently reported as $0.
			for (const id of OPENCODE_GO_ANTHROPIC_FORMAT_MODELS) {
				const info = getOpencodeGoModelInfo(id)
				expect(info).toBeDefined()
				if (info?.supportsPromptCache) {
					expect(info.cacheWritesPrice).toBeDefined()
					expect(info.cacheReadsPrice).toBeDefined()
				}
			}
		})

		it("DeepSeek entries expose supportsMaxTokens so the max-output slider is available", () => {
			expect(getOpencodeGoModelInfo("deepseek-v4-pro")?.supportsMaxTokens).toBe(true)
			expect(getOpencodeGoModelInfo("deepseek-v4-flash")?.supportsMaxTokens).toBe(true)
			expect(getOpencodeGoModelInfo("deepseek-v4.1-flash")?.supportsMaxTokens).toBe(true)
		})
	})

	describe("defaults", () => {
		it("the default model id is a curated OpenAI-compatible model", () => {
			expect(opencodeGoDefaultModelId).toBe("glm-5.2")
			expect(opencodeGoModels[opencodeGoDefaultModelId]).toBeDefined()
			expect(isOpencodeGoAnthropicFormatModel(opencodeGoDefaultModelId)).toBe(false)
		})

		it("exposes a fully-populated default ModelInfo fallback", () => {
			expect(opencodeGoDefaultModelInfo.maxTokens).toBeGreaterThan(0)
			expect(opencodeGoDefaultModelInfo.contextWindow).toBeGreaterThan(0)
			expect(opencodeGoDefaultModelInfo.supportsPromptCache).toBe(false)
			expect(opencodeGoDefaultModelInfo.description).toBeTruthy()
		})

		it("exposes a deterministic default temperature", () => {
			expect(OPENCODE_GO_DEFAULT_TEMPERATURE).toBe(0)
		})
	})
})
