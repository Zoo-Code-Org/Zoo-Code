import { openAiCodexDefaultModelId, openAiCodexModels } from "../providers/openai-codex.js"
import { openAiNativeDefaultModelId, openAiNativeModels } from "../providers/openai.js"
import type { ModelInfo } from "../model.js"

describe("OpenAI native models", () => {
	it.each([
		{ modelId: "gpt-6.3-astra", inputPrice: 8, outputPrice: 40, cacheReadsPrice: 0.4, cacheWritesPrice: 10 },
		{ modelId: "gpt-6.2-sol", inputPrice: 2, outputPrice: 10, cacheReadsPrice: 0.1, cacheWritesPrice: 2.5 },
		{ modelId: "gpt-6.2-astra", inputPrice: 8, outputPrice: 40, cacheReadsPrice: 0.4, cacheWritesPrice: 10 },
	] as const)(
		"publishes provider-specific windows, reasoning, and prices for $modelId",
		({ modelId, inputPrice, outputPrice, cacheReadsPrice, cacheWritesPrice }) => {
			const capabilities = {
				maxTokens: 128_000,
				supportsImages: true,
				supportsPromptCache: true,
				includedTools: ["apply_patch"],
				excludedTools: ["apply_diff", "write_to_file"],
				supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
				requiredReasoningEffort: true,
				supportsVerbosity: true,
				supportsTemperature: false,
			}
			const nativeModel = openAiNativeModels[modelId]
			expect(nativeModel).toMatchObject({
				...capabilities,
				contextWindow: 1_050_000,
				reasoningEffort: "medium",
				inputPrice,
				outputPrice,
				cacheReadsPrice,
				cacheWritesPrice,
				cacheWritesPrice12h: cacheWritesPrice * 2,
				longContextPricing: {
					thresholdTokens: 272_000,
					inputPriceMultiplier: 2,
					outputPriceMultiplier: 1.5,
					cacheReadsPriceMultiplier: 2,
					cacheWritesPriceMultiplier: 2,
					appliesToServiceTiers: ["default", "priority"],
				},
			})
			expect(nativeModel.tiers).toEqual([
				{
					name: "priority",
					contextWindow: 1_050_000,
					inputPrice: inputPrice * 2,
					outputPrice: outputPrice * 2,
					cacheReadsPrice: cacheReadsPrice * 2,
					cacheWritesPrice: cacheWritesPrice * 2,
					cacheWritesPrice12h: cacheWritesPrice * 4,
				},
			])
			expect(openAiCodexModels[modelId]).toMatchObject({
				...capabilities,
				contextWindow: 872_000,
				reasoningEffort: "low",
				inputPrice: 0,
				outputPrice: 0,
			})
		},
	)

	it("exposes GPT-6.3 Astra without persistent or ultra reasoning efforts", () => {
		// The Codex catalog lists "persistent" and "ultra" effort levels for GPT-6.3 Astra,
		// but request and task handling do not support them, so neither is exposed.
		for (const model of [openAiNativeModels["gpt-6.3-astra"], openAiCodexModels["gpt-6.3-astra"]]) {
			expect(model.supportsReasoningEffort).toEqual(["low", "medium", "high", "xhigh", "max"])
		}
	})

	it("describes GPT-6.1 Terra pricing and optional native reasoning without changing defaults", () => {
		expect(openAiNativeDefaultModelId).toBe("gpt-5.6-sol")
		expect(openAiCodexDefaultModelId).toBe("gpt-5.6-sol")
		const model = openAiNativeModels["gpt-6.1-terra"]
		expect(model).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 1_050_000,
			includedTools: ["apply_patch"],
			excludedTools: ["apply_diff", "write_to_file"],
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
			reasoningEffort: "medium",
			supportsTemperature: false,
			supportsVerbosity: true,
			inputPrice: 1,
			outputPrice: 5,
			cacheWritesPrice: 1.25,
			cacheWritesPrice12h: 2.5,
			cacheReadsPrice: 0.05,
			longContextPricing: {
				thresholdTokens: 272_000,
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 1.5,
				cacheWritesPriceMultiplier: 2,
				cacheReadsPriceMultiplier: 2,
				appliesToServiceTiers: ["default", "flex", "priority"],
			},
		})
		expect(model).not.toHaveProperty("requiredReasoningEffort", true)
		expect(model.tiers).toEqual([
			{
				name: "flex",
				contextWindow: 1_050_000,
				inputPrice: 0.5,
				outputPrice: 2.5,
				cacheWritesPrice: 0.625,
				cacheReadsPrice: 0.025,
			},
			{
				name: "priority",
				contextWindow: 1_050_000,
				inputPrice: 2,
				outputPrice: 10,
				cacheWritesPrice: 2.5,
				cacheReadsPrice: 0.1,
			},
		])
		expect(openAiCodexModels["gpt-6.1-terra"]).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 872_000,
			includedTools: ["apply_patch"],
			excludedTools: ["apply_diff", "write_to_file"],
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
			requiredReasoningEffort: true,
			reasoningEffort: "low",
			supportsTemperature: false,
			supportsVerbosity: true,
			inputPrice: 0,
			outputPrice: 0,
		})
	})

	it("describes GPT-6.1 Sol pricing and required reasoning without changing defaults", () => {
		expect(openAiNativeDefaultModelId).toBe("gpt-5.6-sol")
		expect(openAiCodexDefaultModelId).toBe("gpt-5.6-sol")
		expect(openAiNativeModels["gpt-6.1-sol"]).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 1_050_000,
			includedTools: ["apply_patch"],
			excludedTools: ["apply_diff", "write_to_file"],
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
			requiredReasoningEffort: true,
			reasoningEffort: "medium",
			supportsTemperature: false,
			supportsVerbosity: true,
			inputPrice: 2,
			outputPrice: 10,
			cacheWritesPrice: 2.5,
			cacheReadsPrice: 0.1,
			longContextPricing: {
				thresholdTokens: 272_000,
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 1.5,
				cacheWritesPriceMultiplier: 2,
				cacheReadsPriceMultiplier: 2,
				appliesToServiceTiers: ["default", "flex", "priority"],
			},
		})
		expect(openAiNativeModels["gpt-6.1-sol"].tiers).toEqual([
			{
				name: "flex",
				contextWindow: 1_050_000,
				inputPrice: 1,
				outputPrice: 5,
				cacheWritesPrice: 1.25,
				cacheReadsPrice: 0.05,
			},
			{
				name: "priority",
				contextWindow: 1_050_000,
				inputPrice: 4,
				outputPrice: 20,
				cacheWritesPrice: 5,
				cacheReadsPrice: 0.2,
			},
		])
		expect(openAiCodexModels["gpt-6.1-sol"]).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 872_000,
			includedTools: ["apply_patch"],
			excludedTools: ["apply_diff", "write_to_file"],
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
			requiredReasoningEffort: true,
			reasoningEffort: "low",
			supportsTemperature: false,
			inputPrice: 0,
			outputPrice: 0,
		})
	})

	it("describes GPT-6 Astra without changing the provider default", () => {
		expect(openAiNativeDefaultModelId).toBe("gpt-5.6-sol")
		expect(openAiNativeModels["gpt-6-astra"]).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 1_050_000,
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
			requiredReasoningEffort: true,
			reasoningEffort: "medium",
			supportsTemperature: false,
			inputPrice: 10,
			cacheWritesPrice: 12.5,
			cacheReadsPrice: 1,
			outputPrice: 50,
			longContextPricing: {
				thresholdTokens: 272_000,
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 1.5,
				cacheWritesPriceMultiplier: 2,
				cacheReadsPriceMultiplier: 2,
				appliesToServiceTiers: ["default", "flex", "priority"],
			},
		})

		expect(openAiNativeModels["gpt-6-astra"].tiers).toEqual([
			{
				name: "flex",
				contextWindow: 1_050_000,
				inputPrice: 5,
				outputPrice: 25,
				cacheWritesPrice: 6.25,
				cacheReadsPrice: 0.5,
			},
			{
				name: "priority",
				contextWindow: 1_050_000,
				inputPrice: 20,
				outputPrice: 100,
				cacheWritesPrice: 25,
				cacheReadsPrice: 2,
			},
		])
	})

	it("describes GPT-6 Sol and Luna with verified pricing and context metadata", () => {
		expect(openAiNativeModels["gpt-6-sol"]).toEqual({
			maxTokens: 128_000,
			contextWindow: 1_050_000,
			includedTools: ["apply_patch"],
			excludedTools: ["apply_diff", "write_to_file"],
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
			reasoningEffort: "medium",
			inputPrice: 2,
			outputPrice: 10,
			cacheWritesPrice: 2.5,
			cacheWritesPrice12h: 5,
			cacheReadsPrice: 0.2,
			longContextPricing: {
				thresholdTokens: 272_000,
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 1.5,
				cacheWritesPriceMultiplier: 2,
				cacheReadsPriceMultiplier: 2,
				appliesToServiceTiers: ["default", "flex", "priority"],
			},
			supportsVerbosity: true,
			supportsTemperature: false,
			tiers: [
				{
					name: "flex",
					contextWindow: 1_050_000,
					inputPrice: 1,
					outputPrice: 5,
					cacheWritesPrice: 1.25,
					cacheReadsPrice: 0.1,
				},
				{
					name: "priority",
					contextWindow: 1_050_000,
					inputPrice: 4,
					outputPrice: 20,
					cacheWritesPrice: 5,
					cacheReadsPrice: 0.4,
				},
			],
			description: "GPT-6 Sol: OpenAI's cost-efficient frontier model for complex coding and agentic workflows",
		})

		expect(openAiNativeModels["gpt-6-luna"]).toEqual({
			maxTokens: 128_000,
			contextWindow: 1_050_000,
			includedTools: ["apply_patch"],
			excludedTools: ["apply_diff", "write_to_file"],
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
			reasoningEffort: "medium",
			inputPrice: 0.1,
			outputPrice: 0.5,
			cacheWritesPrice: 0.125,
			cacheWritesPrice12h: 0.25,
			cacheReadsPrice: 0.01,
			longContextPricing: {
				thresholdTokens: 272_000,
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 1.5,
				cacheWritesPriceMultiplier: 2,
				cacheReadsPriceMultiplier: 2,
				appliesToServiceTiers: ["default", "flex", "priority"],
			},
			supportsVerbosity: true,
			supportsTemperature: false,
			tiers: [
				{
					name: "flex",
					contextWindow: 1_050_000,
					inputPrice: 0.05,
					outputPrice: 0.25,
					cacheWritesPrice: 0.0625,
					cacheReadsPrice: 0.005,
				},
				{
					name: "priority",
					contextWindow: 1_050_000,
					inputPrice: 0.2,
					outputPrice: 1,
					cacheWritesPrice: 0.25,
					cacheReadsPrice: 0.02,
				},
			],
			description: "GPT-6 Luna: The fastest, most affordable member of the GPT-6 family",
		})
	})

	it("uses current GPT-5.6 base pricing and context metadata", () => {
		expect(openAiNativeModels["gpt-5.6-sol"]).toMatchObject({
			contextWindow: 1_050_000,
			inputPrice: 5,
			cacheWritesPrice: 6.25,
			cacheReadsPrice: 0.5,
			outputPrice: 30,
		})
		expect(openAiNativeModels["gpt-5.6-terra"]).toMatchObject({
			contextWindow: 1_050_000,
			inputPrice: 2,
			cacheWritesPrice: 2.5,
			cacheReadsPrice: 0.2,
			outputPrice: 12,
		})
		expect(openAiNativeModels["gpt-5.6-luna"]).toMatchObject({
			contextWindow: 1_050_000,
			inputPrice: 0.2,
			cacheWritesPrice: 0.25,
			cacheReadsPrice: 0.02,
			outputPrice: 1.2,
		})
	})

	it("exposes the GPT-5.5/5.4/5.2 Pro models with published pro pricing and limits", () => {
		// https://developers.openai.com/api/docs/models/gpt-5.5-pro
		expect(openAiNativeModels["gpt-5.5-pro"]).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 1_050_000,
			supportsImages: true,
			supportsReasoningEffort: ["medium", "high", "xhigh"],
			reasoningEffort: "high",
			inputPrice: 30,
			outputPrice: 180,
			longContextPricing: {
				thresholdTokens: 272_000,
				inputPriceMultiplier: 2,
				outputPriceMultiplier: 1.5,
			},
		})
		// Pro models have no cached-input discount, so no cache rates are published.
		expect(openAiNativeModels["gpt-5.5-pro"]).not.toHaveProperty("cacheReadsPrice")

		// https://developers.openai.com/api/docs/models/gpt-5.4-pro
		expect(openAiNativeModels["gpt-5.4-pro"]).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 1_050_000,
			supportsReasoningEffort: ["medium", "high", "xhigh"],
			reasoningEffort: "medium",
			inputPrice: 30,
			outputPrice: 180,
		})

		// https://developers.openai.com/api/docs/models/gpt-5.2-pro
		expect(openAiNativeModels["gpt-5.2-pro"]).toMatchObject({
			maxTokens: 128_000,
			contextWindow: 400_000,
			supportsReasoningEffort: ["medium", "high", "xhigh"],
			inputPrice: 21,
			outputPrice: 168,
		})
	})

	it("marks models OpenAI already shut down as deprecated", () => {
		// https://developers.openai.com/api/docs/deprecations
		const shutDownModelIds = [
			"gpt-5",
			"gpt-5-2025-08-07",
			"gpt-5-mini",
			"gpt-5-mini-2025-08-07",
			"gpt-5-nano",
			"gpt-5-nano-2025-08-07",
			"gpt-5-codex",
			"gpt-5-chat-latest",
			"gpt-5.1-codex",
			"gpt-5.1-codex-max",
			"gpt-5.1-codex-mini",
			"gpt-5.2-codex",
			"gpt-5.2-chat-latest",
			"gpt-5.3-chat-latest",
			"gpt-4.1-nano",
			"o1-preview",
			"o1-mini",
			"o3-high",
			"o3-low",
			"o3-mini",
			"o3-mini-high",
			"o3-mini-low",
			"o4-mini",
			"o4-mini-high",
			"o4-mini-low",
			"codex-mini-latest",
		] as const

		for (const modelId of shutDownModelIds) {
			const model = openAiNativeModels[modelId] as ModelInfo
			expect(model, modelId).toBeDefined()
			expect(model.deprecated, modelId).toBe(true)
		}
	})

	it("marks models OpenAI scheduled for retirement as deprecated while keeping active models selectable", () => {
		const retiringModelIds = [
			"gpt-4o",
			"gpt-4o-mini",
			"gpt-4.1",
			"gpt-4.1-mini",
			"gpt-5.1",
			"gpt-5.3-codex",
			"gpt-5.4-nano",
		] as const

		for (const modelId of retiringModelIds) {
			expect((openAiNativeModels[modelId] as ModelInfo).deprecated, modelId).toBe(true)
		}

		for (const modelId of ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.5", "gpt-5.6-sol"] as const) {
			expect((openAiNativeModels[modelId] as ModelInfo).deprecated, modelId).toBeFalsy()
		}
	})
})

describe("OpenAI Codex models", () => {
	it("describes GPT-6 Sol and Luna subscription contracts", () => {
		expect(openAiCodexModels["gpt-6-sol"]).toEqual({
			maxTokens: 128_000,
			contextWindow: 372_000,
			includedTools: ["apply_patch"],
			excludedTools: ["apply_diff", "write_to_file"],
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
			reasoningEffort: "medium",
			inputPrice: 0,
			outputPrice: 0,
			supportsVerbosity: true,
			supportsTemperature: false,
			description:
				"GPT-6 Sol: OpenAI's cost-efficient frontier model for complex coding and agentic workflows via ChatGPT subscription",
		})

		expect(openAiCodexModels["gpt-6-luna"]).toEqual({
			maxTokens: 128_000,
			contextWindow: 372_000,
			includedTools: ["apply_patch"],
			excludedTools: ["apply_diff", "write_to_file"],
			supportsImages: true,
			supportsPromptCache: true,
			supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
			reasoningEffort: "medium",
			inputPrice: 0,
			outputPrice: 0,
			supportsVerbosity: true,
			supportsTemperature: false,
			description: "GPT-6 Luna: The fastest, most affordable member of the GPT-6 family via ChatGPT subscription",
		})
	})
})
