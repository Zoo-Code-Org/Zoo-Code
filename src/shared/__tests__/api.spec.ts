import { type ModelInfo, type ProviderSettings, ANTHROPIC_DEFAULT_MAX_TOKENS } from "@roo-code/types"

import {
	getModelMaxOutputTokens,
	shouldUseReasoningBudget,
	shouldUseReasoningEffort,
	withReasoningEffortOverride,
} from "../api"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

describe("getModelMaxOutputTokens", () => {
	const mockModel: ModelInfo = {
		maxTokens: 8192,
		contextWindow: 200000,
		supportsPromptCache: true,
	}

	test("should return model maxTokens when maxTokens is within 20% of context window", () => {
		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.anthropic,
		}

		// mockModel has maxTokens: 8192 and contextWindow: 200000
		// 8192 is 4.096% of 200000, which is <= 20%, so it should use model.maxTokens
		const result = getModelMaxOutputTokens({
			modelId: "claude-3-5-sonnet-20241022",
			model: mockModel,
			settings,
		})

		expect(result).toBe(8192)
	})

	test("should handle reasoning budget models correctly", () => {
		const reasoningModel: ModelInfo = {
			...mockModel,
			supportsReasoningBudget: true,
			requiredReasoningBudget: true,
		}

		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.anthropic,
			enableReasoningEffort: true,
			modelMaxTokens: 32000,
		}

		const result = getModelMaxOutputTokens({
			modelId: "claude-3-7-sonnet-20250219",
			model: reasoningModel,
			settings,
		})

		expect(result).toBe(32000)
	})

	test("should return default of 8192 when maxTokens is undefined", () => {
		const modelWithoutMaxTokens: ModelInfo = {
			contextWindow: 100000,
			supportsPromptCache: true,
		}

		const result = getModelMaxOutputTokens({
			modelId: "some-model",
			model: modelWithoutMaxTokens,
			settings: {},
		})

		expect(result).toBe(8192)
	})

	test("should return ANTHROPIC_DEFAULT_MAX_TOKENS for Anthropic models that support reasoning budget but aren't using it", () => {
		const anthropicModelId = "claude-sonnet-4-20250514"
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			supportsReasoningBudget: true,
			maxTokens: 64_000, // This should be ignored
		}

		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.anthropic,
			enableReasoningEffort: false, // Not using reasoning
		}

		const result = getModelMaxOutputTokens({ modelId: anthropicModelId, model, settings })
		expect(result).toBe(ANTHROPIC_DEFAULT_MAX_TOKENS) // Should be 8192, not 64_000
	})

	test.each([
		[32_000, 32_000],
		[160_000, 128_000],
		[undefined, ANTHROPIC_DEFAULT_MAX_TOKENS],
		[0, ANTHROPIC_DEFAULT_MAX_TOKENS],
		[-1, ANTHROPIC_DEFAULT_MAX_TOKENS],
	])("handles hybrid output override %s without reasoning", (modelMaxTokens, expected) => {
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			maxTokens: 128_000,
			supportsPromptCache: true,
			supportsReasoningBudget: true,
			supportsMaxTokens: true,
		}

		expect(
			getModelMaxOutputTokens({
				modelId: "anthropic.claude-sonnet-5",
				model,
				settings: { enableReasoningEffort: false, modelMaxTokens },
			}),
		).toBe(expected)
	})

	test("should preserve Anthropic hybrid token handling when a model also supports binary reasoning", () => {
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			supportsPromptCache: true,
			supportsReasoningBudget: true,
			supportsReasoningBinary: true,
			maxTokens: 128_000,
		}

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-opus-4-7",
				model,
				settings: { apiProvider: providerIdentifiers.anthropic, enableReasoningEffort: false },
			}),
		).toBe(ANTHROPIC_DEFAULT_MAX_TOKENS)

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-opus-4-7",
				model,
				settings: {
					apiProvider: providerIdentifiers.anthropic,
					enableReasoningEffort: true,
					modelMaxTokens: 32_768,
				},
			}),
		).toBe(32_768)
	})

	test("should preserve Anthropic hybrid token handling for Claude Opus 4.8", () => {
		// 4.8 inherits the same adaptive-thinking + binary-reasoning capability as 4.7
		// (no breaking API changes between 4.7 and 4.8 per the official migration guide).
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			supportsPromptCache: true,
			supportsReasoningBudget: true,
			supportsReasoningBinary: true,
			supportsTemperature: false,
			maxTokens: 128_000,
		}

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-opus-4-8",
				model,
				settings: { apiProvider: providerIdentifiers.anthropic, enableReasoningEffort: false },
			}),
		).toBe(ANTHROPIC_DEFAULT_MAX_TOKENS)

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-opus-4-8",
				model,
				settings: {
					apiProvider: providerIdentifiers.anthropic,
					enableReasoningEffort: true,
					modelMaxTokens: 32_768,
				},
			}),
		).toBe(32_768)
	})

	test("should preserve Anthropic hybrid token handling for Claude Fable 5", () => {
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			supportsPromptCache: true,
			supportsReasoningBudget: true,
			supportsReasoningBinary: true,
			supportsTemperature: false,
			maxTokens: 128_000,
		}

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-fable-5",
				model,
				settings: { apiProvider: providerIdentifiers.anthropic, enableReasoningEffort: false },
			}),
		).toBe(ANTHROPIC_DEFAULT_MAX_TOKENS)

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-fable-5",
				model,
				settings: {
					apiProvider: providerIdentifiers.anthropic,
					enableReasoningEffort: true,
					modelMaxTokens: 32_768,
				},
			}),
		).toBe(32_768)
	})

	test("should preserve Anthropic hybrid token handling for Claude Sonnet 5", () => {
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			supportsPromptCache: true,
			supportsReasoningBudget: true,
			supportsReasoningBinary: true,
			supportsTemperature: false,
			maxTokens: 128_000,
		}

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-sonnet-5",
				model,
				settings: { apiProvider: providerIdentifiers.anthropic, enableReasoningEffort: false },
			}),
		).toBe(ANTHROPIC_DEFAULT_MAX_TOKENS)

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-sonnet-5",
				model,
				settings: {
					apiProvider: providerIdentifiers.anthropic,
					enableReasoningEffort: true,
					modelMaxTokens: 32_768,
				},
			}),
		).toBe(32_768)
	})

	test("should preserve Anthropic hybrid token handling for Claude Opus 5", () => {
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			supportsPromptCache: true,
			supportsReasoningBudget: true,
			supportsReasoningBinary: true,
			supportsTemperature: false,
			maxTokens: 128_000,
		}

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-opus-5",
				model,
				settings: { apiProvider: providerIdentifiers.anthropic, enableReasoningEffort: false },
			}),
		).toBe(ANTHROPIC_DEFAULT_MAX_TOKENS)

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-opus-5",
				model,
				settings: {
					apiProvider: providerIdentifiers.anthropic,
					enableReasoningEffort: true,
					modelMaxTokens: 32_768,
				},
			}),
		).toBe(32_768)
	})

	test("should preserve Anthropic hybrid token handling for Claude Haiku 5.5", () => {
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			supportsPromptCache: true,
			supportsReasoningBudget: true,
			supportsReasoningBinary: true,
			supportsTemperature: false,
			maxTokens: 128_000,
		}

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-haiku-5-5",
				model,
				settings: { apiProvider: providerIdentifiers.anthropic, enableReasoningEffort: false },
			}),
		).toBe(ANTHROPIC_DEFAULT_MAX_TOKENS)

		expect(
			getModelMaxOutputTokens({
				modelId: "claude-haiku-5-5",
				model,
				settings: {
					apiProvider: providerIdentifiers.anthropic,
					enableReasoningEffort: true,
					modelMaxTokens: 32_768,
				},
			}),
		).toBe(32_768)
	})

	test("should return model.maxTokens for non-Anthropic models that support reasoning budget but aren't using it", () => {
		const geminiModelId = "gemini-2.5-flash-preview-04-17"
		const model: ModelInfo = {
			contextWindow: 1_048_576,
			supportsPromptCache: false,
			supportsReasoningBudget: true,
			maxTokens: 65_535, // 65_535 is ~6.25% of 1_048_576, which is <= 20%
		}

		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.gemini,
			enableReasoningEffort: false, // Not using reasoning
		}

		const result = getModelMaxOutputTokens({ modelId: geminiModelId, model, settings })
		expect(result).toBe(65_535) // Should use model.maxTokens since it's within 20% threshold
	})

	test("should clamp maxTokens to 20% of context window when maxTokens exceeds threshold", () => {
		const model: ModelInfo = {
			contextWindow: 100_000,
			supportsPromptCache: false,
			maxTokens: 50_000, // 50% of context window, exceeds 20% threshold
		}

		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
		}

		const result = getModelMaxOutputTokens({
			modelId: "gpt-4",
			model,
			settings,
			format: "openai",
		})
		// Should clamp to 20% of context window: 100_000 * 0.2 = 20_000
		expect(result).toBe(20_000)
	})

	test("should clamp maxTokens to 20% of context window for Anthropic models when maxTokens exceeds threshold", () => {
		const model: ModelInfo = {
			contextWindow: 100_000,
			supportsPromptCache: true,
			maxTokens: 50_000, // 50% of context window, exceeds 20% threshold
		}

		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.anthropic,
		}

		const result = getModelMaxOutputTokens({
			modelId: "claude-3-5-sonnet-20241022",
			model,
			settings,
		})
		// Should clamp to 20% of context window: 100_000 * 0.2 = 20_000
		expect(result).toBe(20_000)
	})

	test("should use model.maxTokens when exactly at 20% threshold", () => {
		const model: ModelInfo = {
			contextWindow: 100_000,
			supportsPromptCache: false,
			maxTokens: 20_000, // Exactly 20% of context window
		}

		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
		}

		const result = getModelMaxOutputTokens({
			modelId: "gpt-4",
			model,
			settings,
			format: "openai",
		})
		expect(result).toBe(20_000) // Should use model.maxTokens since it's exactly at 20%
	})

	test("should bypass 20% cap for GPT-5 models and use exact configured max tokens", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: false,
			maxTokens: 128_000, // 64% of context window, normally would be capped
		}

		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
		}

		// Test various GPT-5 model IDs
		const gpt5ModelIds = ["gpt-5", "gpt-5-turbo", "GPT-5", "openai/gpt-5-preview", "gpt-5-32k", "GPT-5-TURBO"]

		gpt5ModelIds.forEach((modelId) => {
			const result = getModelMaxOutputTokens({
				modelId,
				model,
				settings,
				format: "openai",
			})
			// Should use full 128k tokens, not capped to 20% (40k)
			expect(result).toBe(128_000)
		})
	})

	test("should honor the user's modelMaxTokens override for supportsMaxTokens models (e.g. Z.ai GLM)", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: false,
			supportsMaxTokens: true,
			maxTokens: 98_304, // model ceiling, well above the 20% clamp (40k)
		}

		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.zai,
			modelMaxTokens: 64_000, // user override, above 20% of the context window (40k)
		}

		const result = getModelMaxOutputTokens({ modelId: "glm-4.6", model, settings, format: "openai" })
		// Honored instead of clamped to 20% of the context window.
		expect(result).toBe(64_000)
	})

	test("should cap the supportsMaxTokens override at the model's own maxTokens ceiling", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: false,
			supportsMaxTokens: true,
			maxTokens: 32_000,
		}

		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.zai,
			modelMaxTokens: 999_999, // beyond the model ceiling
		}

		const result = getModelMaxOutputTokens({ modelId: "glm-4.6", model, settings, format: "openai" })
		expect(result).toBe(32_000)
	})

	test("should still apply 20% cap to non-GPT-5 models", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: false,
			maxTokens: 128_000, // 64% of context window, should be capped
		}

		const settings: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
		}

		// Test non-GPT-5 model IDs
		const nonGpt5ModelIds = ["gpt-4", "gpt-4-turbo", "gpt-3.5-turbo", "claude-3-5-sonnet", "gemini-pro"]

		nonGpt5ModelIds.forEach((modelId) => {
			const result = getModelMaxOutputTokens({
				modelId,
				model,
				settings,
				format: "openai",
			})
			// Should be capped to 20% of context window: 200_000 * 0.2 = 40_000
			expect(result).toBe(40_000)
		})
	})

	test("should handle GPT-5 models with various max token configurations", () => {
		const testCases = [
			{
				maxTokens: 128_000,
				contextWindow: 200_000,
				expected: 128_000, // Uses full 128k
			},
			{
				maxTokens: 64_000,
				contextWindow: 200_000,
				expected: 64_000, // Uses configured 64k
			},
			{
				maxTokens: 256_000,
				contextWindow: 400_000,
				expected: 256_000, // Uses full 256k even though it's 64% of context
			},
		]

		testCases.forEach(({ maxTokens, contextWindow, expected }) => {
			const model: ModelInfo = {
				contextWindow,
				supportsPromptCache: false,
				maxTokens,
			}

			const result = getModelMaxOutputTokens({
				modelId: "gpt-5-turbo",
				model,
				settings: { apiProvider: providerIdentifiers.openai },
				format: "openai",
			})

			expect(result).toBe(expected)
		})
	})

	test("should still clamp Z.ai models to 20% of context window by default", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			maxTokens: 131_072,
			supportsReasoningEffort: ["disable", "medium"],
		}

		const result = getModelMaxOutputTokens({
			modelId: "glm-5.1",
			model,
			settings: { apiProvider: providerIdentifiers.zai },
			format: "openai",
		})

		expect(result).toBe(40_000)
	})

	test("should still clamp non-Z.ai models with high maxTokens to 20% of context window", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: false,
			maxTokens: 131_072,
		}

		const result = getModelMaxOutputTokens({
			modelId: "glm-5.1",
			model,
			settings: { apiProvider: providerIdentifiers.openai },
			format: "openai",
		})

		expect(result).toBe(40_000)
	})

	test("should return modelMaxTokens from settings when reasoning budget is required", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			requiredReasoningBudget: true,
			maxTokens: 8000,
		}

		const settings: ProviderSettings = {
			modelMaxTokens: 4000,
		}

		expect(getModelMaxOutputTokens({ modelId: "test", model, settings })).toBe(4000)
	})

	test("should return default 16_384 for reasoning budget models when modelMaxTokens not provided", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			requiredReasoningBudget: true,
			maxTokens: 8000,
		}

		const settings = {}

		expect(getModelMaxOutputTokens({ modelId: "test", model, settings })).toBe(16_384)
	})
})

describe("shouldUseReasoningBudget", () => {
	test("should return true when model has requiredReasoningBudget", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			requiredReasoningBudget: true,
		}

		// Should return true regardless of settings
		expect(shouldUseReasoningBudget({ model })).toBe(true)
		expect(shouldUseReasoningBudget({ model, settings: {} })).toBe(true)
		expect(shouldUseReasoningBudget({ model, settings: { enableReasoningEffort: false } })).toBe(true)
	})

	test("should return true when model supports reasoning budget and settings enable reasoning effort", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			supportsReasoningBudget: true,
		}

		const settings: ProviderSettings = {
			enableReasoningEffort: true,
		}

		expect(shouldUseReasoningBudget({ model, settings })).toBe(true)
	})

	test("should return false when model supports reasoning budget but settings don't enable reasoning effort", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			supportsReasoningBudget: true,
		}

		const settings: ProviderSettings = {
			enableReasoningEffort: false,
		}

		expect(shouldUseReasoningBudget({ model, settings })).toBe(false)
		expect(shouldUseReasoningBudget({ model, settings: {} })).toBe(false)
		expect(shouldUseReasoningBudget({ model })).toBe(false)
	})

	test("should return false when model doesn't support reasoning budget", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
		}

		const settings: ProviderSettings = {
			enableReasoningEffort: true,
		}

		expect(shouldUseReasoningBudget({ model, settings })).toBe(false)
		expect(shouldUseReasoningBudget({ model })).toBe(false)
	})
})

describe("shouldUseReasoningEffort", () => {
	test("should return true when model has reasoningEffort property", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			reasoningEffort: "medium",
		}

		expect(shouldUseReasoningEffort({ model })).toBe(true)
		expect(shouldUseReasoningEffort({ model, settings: {} })).toBe(true)
		expect(shouldUseReasoningEffort({ model, settings: { reasoningEffort: undefined } })).toBe(true)
	})

	test("should return false when enableReasoningEffort is false, even if reasoningEffort is set", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			supportsReasoningEffort: true,
		}

		const settings: ProviderSettings = {
			enableReasoningEffort: false,
			reasoningEffort: "medium",
		}

		expect(shouldUseReasoningEffort({ model, settings })).toBe(false)
	})

	test("should return false when enableReasoningEffort is false, even if model has reasoningEffort property", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			reasoningEffort: "medium",
		}

		const settings: ProviderSettings = {
			enableReasoningEffort: false,
		}

		expect(shouldUseReasoningEffort({ model, settings })).toBe(false)
	})

	test("should return true when model supports reasoning effort and settings provide reasoning effort", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			supportsReasoningEffort: true,
		}

		const settings: ProviderSettings = {
			reasoningEffort: "high",
		}

		expect(shouldUseReasoningEffort({ model, settings })).toBe(true)
	})

	test("should return false when model supports reasoning effort but settings don't provide reasoning effort", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			supportsReasoningEffort: true,
		}

		const settings: ProviderSettings = {
			reasoningEffort: undefined,
		}

		expect(shouldUseReasoningEffort({ model, settings })).toBe(false)
		expect(shouldUseReasoningEffort({ model, settings: {} })).toBe(false)
		expect(shouldUseReasoningEffort({ model })).toBe(false)
	})

	test("should return false when model doesn't support reasoning effort and has no default", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
		}

		const settings: ProviderSettings = {
			reasoningEffort: "high",
		}

		expect(shouldUseReasoningEffort({ model, settings })).toBe(false)
		expect(shouldUseReasoningEffort({ model })).toBe(false)
	})

	test("should handle different reasoning effort values", () => {
		const model: ModelInfo = {
			contextWindow: 200_000,
			supportsPromptCache: true,
			supportsReasoningEffort: true,
		}

		const settingsLow: ProviderSettings = { reasoningEffort: "low" }
		const settingsMedium: ProviderSettings = { reasoningEffort: "medium" }
		const settingsHigh: ProviderSettings = { reasoningEffort: "high" }

		expect(shouldUseReasoningEffort({ model, settings: settingsLow })).toBe(true)
		expect(shouldUseReasoningEffort({ model, settings: settingsMedium })).toBe(true)
		expect(shouldUseReasoningEffort({ model, settings: settingsHigh })).toBe(true)
	})

	// New cases for extended capability surface
	test("array capability includes 'disable' with selection 'disable' -> false", () => {
		const model: ModelInfo = {
			contextWindow: 100_000,
			supportsPromptCache: true,
			supportsReasoningEffort: ["disable", "low", "medium", "high"],
		}
		const settings: ProviderSettings = { enableReasoningEffort: true, reasoningEffort: "disable" }
		expect(shouldUseReasoningEffort({ model, settings })).toBe(false)
	})

	test("array capability includes 'none' with settings.reasoningEffort='none' -> true", () => {
		const model: ModelInfo = {
			contextWindow: 100_000,
			supportsPromptCache: true,
			supportsReasoningEffort: ["none", "minimal", "low", "medium", "high"],
		}
		const settings: ProviderSettings = { enableReasoningEffort: true, reasoningEffort: "none" }
		expect(shouldUseReasoningEffort({ model, settings })).toBe(true)
	})

	test("array capability includes 'minimal' with settings.reasoningEffort='minimal' -> true", () => {
		const model: ModelInfo = {
			contextWindow: 100_000,
			supportsPromptCache: true,
			supportsReasoningEffort: ["none", "minimal", "low", "medium", "high"],
		}
		const settings: ProviderSettings = { enableReasoningEffort: true, reasoningEffort: "minimal" }
		expect(shouldUseReasoningEffort({ model, settings })).toBe(true)
	})

	test("boolean true with 'none' and 'minimal' -> true", () => {
		const model: ModelInfo = {
			contextWindow: 100_000,
			supportsPromptCache: true,
			supportsReasoningEffort: true,
		}
		expect(shouldUseReasoningEffort({ model, settings: { reasoningEffort: "none" } })).toBe(true)
		expect(shouldUseReasoningEffort({ model, settings: { reasoningEffort: "minimal" } })).toBe(true)
	})

	test("array capability with model default effort and no settings -> true when default is in the ladder", () => {
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			supportsPromptCache: true,
			supportsReasoningEffort: ["low", "high", "max"],
			reasoningEffort: "high",
		}

		expect(shouldUseReasoningEffort({ model })).toBe(true)
		expect(shouldUseReasoningEffort({ model, settings: {} })).toBe(true)
		expect(shouldUseReasoningEffort({ model, settings: { reasoningEffort: undefined } })).toBe(true)
	})

	test("array capability with model default effort returns false when enableReasoningEffort is false", () => {
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			supportsPromptCache: true,
			supportsReasoningEffort: ["low", "high", "max"],
			reasoningEffort: "high",
		}

		expect(shouldUseReasoningEffort({ model, settings: { enableReasoningEffort: false } })).toBe(false)
		expect(
			shouldUseReasoningEffort({ model, settings: { enableReasoningEffort: false, reasoningEffort: "high" } }),
		).toBe(false)
	})

	test("array capability with a user-selected effort outside the ladder -> false", () => {
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			supportsPromptCache: true,
			supportsReasoningEffort: ["low", "high", "max"],
			reasoningEffort: "high",
		}

		// The selection wins over the model default, but "medium" is not in the K3
		// ladder, so reasoning must be omitted rather than sent as an unsupported effort.
		expect(shouldUseReasoningEffort({ model, settings: { reasoningEffort: "medium" } })).toBe(false)
		expect(
			shouldUseReasoningEffort({
				model,
				settings: { enableReasoningEffort: true, reasoningEffort: "medium" },
			}),
		).toBe(false)
	})
})

describe("withReasoningEffortOverride", () => {
	const effortModel: ModelInfo = {
		contextWindow: 1_000_000,
		supportsPromptCache: true,
		supportsReasoningEffort: ["disable", "none", "low", "medium", "high"],
	}
	const modelWith = (overrides: Partial<ModelInfo>): ModelInfo => ({ ...effortModel, ...overrides })

	test("returns the settings untouched when no override is set", () => {
		const settings: ProviderSettings = { enableReasoningEffort: true, reasoningEffort: "medium" }

		expect(withReasoningEffortOverride(settings, effortModel)).toBe(settings)
	})

	test("folds a concrete override into the effort and enables reasoning", () => {
		const settings: ProviderSettings = {
			enableReasoningEffort: false,
			reasoningEffort: "low",
			reasoningEffortOverride: "high",
		}

		expect(withReasoningEffortOverride(settings, effortModel)).toEqual({
			enableReasoningEffort: true,
			reasoningEffort: "high",
			reasoningEffortOverride: "high",
		})
	})

	test("folds the 'none' override with reasoning enabled", () => {
		const settings: ProviderSettings = { enableReasoningEffort: false, reasoningEffortOverride: "none" }

		expect(withReasoningEffortOverride(settings, effortModel)).toEqual({
			enableReasoningEffort: true,
			reasoningEffort: "none",
			reasoningEffortOverride: "none",
		})
	})

	test("folds the 'disable' override into an explicit off state", () => {
		const settings: ProviderSettings = {
			enableReasoningEffort: true,
			reasoningEffort: "high",
			reasoningEffortOverride: "disable",
		}

		expect(withReasoningEffortOverride(settings, effortModel)).toEqual({
			enableReasoningEffort: false,
			reasoningEffort: "disable",
			reasoningEffortOverride: "disable",
		})
	})

	test("does not mutate the original settings", () => {
		const settings: ProviderSettings = {
			enableReasoningEffort: false,
			reasoningEffort: "low",
			reasoningEffortOverride: "high",
		}

		withReasoningEffortOverride(settings, effortModel)

		expect(settings.enableReasoningEffort).toBe(false)
		expect(settings.reasoningEffort).toBe("low")
	})

	test("override lets shouldUseReasoningEffort accept a concrete effort when folded", () => {
		const model: ModelInfo = {
			contextWindow: 1_000_000,
			supportsPromptCache: true,
			supportsReasoningEffort: ["low", "medium", "high"],
		}

		const settings = withReasoningEffortOverride(
			{
				enableReasoningEffort: false,
				reasoningEffort: "low",
				reasoningEffortOverride: "high",
			},
			model,
		)

		expect(shouldUseReasoningEffort({ model, settings })).toBe(true)
	})

	it.each([
		["unsupported effort", modelWith({ supportsReasoningEffort: ["low"] })],
		["empty effort list", modelWith({ supportsReasoningEffort: [] })],
		["no effort capability", modelWith({ supportsReasoningEffort: undefined })],
		["binary-only reasoning", modelWith({ supportsReasoningEffort: undefined, supportsReasoningBinary: true })],
		["budget-only reasoning", modelWith({ supportsReasoningEffort: undefined, supportsReasoningBudget: true })],
	] satisfies Array<[string, ModelInfo]>)("keeps configured behavior for %s", (_label, model) => {
		const settings: ProviderSettings = {
			enableReasoningEffort: false,
			reasoningEffort: "low",
			reasoningEffortOverride: "high",
		}

		expect(withReasoningEffortOverride(settings, model)).toBe(settings)
	})

	test("does not let an override disable required reasoning", () => {
		const settings: ProviderSettings = {
			enableReasoningEffort: true,
			reasoningEffort: "high",
			reasoningEffortOverride: "disable",
		}

		expect(withReasoningEffortOverride(settings, { ...effortModel, requiredReasoningEffort: true })).toBe(settings)
	})
})
