import { z } from "zod"

import { modelInfoSchema, type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	baseProviderSettingsShape,
	createModelIdAccessor,
	createProviderDefinition,
	NO_DEFAULT_MODEL_ID,
} from "./common.js"

// https://openai.com/api/pricing/
export const openAiModelsMessageTypes = ["requestOpenAiModels", "openAiModels"] as const

export const openAiModelsMessageTypeSchema = z.enum(openAiModelsMessageTypes)

export const OpenAiModelsMessageType = openAiModelsMessageTypeSchema.enum

export type OpenAiModelsMessageType = z.infer<typeof openAiModelsMessageTypeSchema>

export type OpenAiNativeModelId = keyof typeof openAiNativeModels

export const OPENAI_API_PROTOCOL = "openai"
export const openAiNativeDefaultModelId: OpenAiNativeModelId = "gpt-5.6-sol"

const gpt62NativeModelInfo = {
	maxTokens: 128_000,
	contextWindow: 1_050_000,
	includedTools: ["apply_patch"],
	excludedTools: ["apply_diff", "write_to_file"],
	supportsImages: true,
	supportsPromptCache: true,
	supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
	requiredReasoningEffort: true,
	reasoningEffort: "medium",
	supportsVerbosity: true,
	supportsTemperature: false,
	longContextPricing: {
		thresholdTokens: 272_000,
		inputPriceMultiplier: 2,
		outputPriceMultiplier: 1.5,
		cacheWritesPriceMultiplier: 2,
		cacheReadsPriceMultiplier: 2,
		appliesToServiceTiers: ["default", "priority"],
	},
} as const satisfies ModelInfo

export const openAiNativeModels = {
	// https://developers.openai.com/api/docs/models/gpt-6.3-astra
	"gpt-6.3-astra": {
		...gpt62NativeModelInfo,
		inputPrice: 8,
		outputPrice: 40,
		cacheWritesPrice: 10,
		cacheWritesPrice12h: 20,
		cacheReadsPrice: 0.4,
		tiers: [
			{
				name: "priority",
				contextWindow: gpt62NativeModelInfo.contextWindow,
				inputPrice: 16,
				outputPrice: 80,
				cacheWritesPrice: 20,
				cacheWritesPrice12h: 40,
				cacheReadsPrice: 0.8,
			},
		],
		description: "GPT-6.3 Astra: OpenAI's flagship model for complex coding, visual design, and professional work",
	},
	// https://developers.openai.com/api/docs/models/gpt-6.2-sol
	"gpt-6.2-sol": {
		...gpt62NativeModelInfo,
		inputPrice: 2,
		outputPrice: 10,
		cacheReadsPrice: 0.1,
		cacheWritesPrice: 2.5,
		cacheWritesPrice12h: 5,
		tiers: [
			{
				name: "priority",
				contextWindow: gpt62NativeModelInfo.contextWindow,
				inputPrice: 4,
				outputPrice: 20,
				cacheReadsPrice: 0.2,
				cacheWritesPrice: 5,
				cacheWritesPrice12h: 10,
			},
		],
		description: "GPT-6.2 Sol for everyday coding and agent workflows",
	},
	// https://developers.openai.com/api/docs/models/gpt-6.2-astra
	"gpt-6.2-astra": {
		...gpt62NativeModelInfo,
		inputPrice: 8,
		outputPrice: 40,
		cacheReadsPrice: 0.4,
		cacheWritesPrice: 10,
		cacheWritesPrice12h: 20,
		tiers: [
			{
				name: "priority",
				contextWindow: gpt62NativeModelInfo.contextWindow,
				inputPrice: 16,
				outputPrice: 80,
				cacheReadsPrice: 0.8,
				cacheWritesPrice: 20,
				cacheWritesPrice12h: 40,
			},
		],
		description: "GPT-6.2 Astra for complex software engineering and professional work",
	},
	// https://developers.openai.com/api/docs/models/gpt-6.1-terra
	"gpt-6.1-terra": {
		maxTokens: 128000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "medium",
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
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [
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
		],
		description: "GPT-6.1 Terra: Fast, efficient visual reasoning, precise computer use, and natural writing",
	},
	// https://developers.openai.com/api/docs/models/gpt-6.1-sol
	"gpt-6.1-sol": {
		maxTokens: 128000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		requiredReasoningEffort: true,
		reasoningEffort: "medium",
		inputPrice: 2.0,
		outputPrice: 10.0,
		cacheWritesPrice: 2.5,
		cacheWritesPrice12h: 5, // $5.00 per million tokens (2.5x input price, 12h cache writes)
		cacheReadsPrice: 0.1,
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
				inputPrice: 1.0,
				outputPrice: 5.0,
				cacheWritesPrice: 1.25,
				cacheReadsPrice: 0.05,
			},
			{
				name: "priority",
				contextWindow: 1_050_000,
				inputPrice: 4.0,
				outputPrice: 20.0,
				cacheWritesPrice: 5.0,
				cacheReadsPrice: 0.2,
			},
		],
		description: "GPT-6.1 Sol: Near-Astra performance for complex coding and professional work at a lower cost",
	},
	"gpt-6-astra": {
		maxTokens: 128000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"],
		requiredReasoningEffort: true,
		reasoningEffort: "medium",
		inputPrice: 10.0,
		outputPrice: 50.0,
		cacheWritesPrice: 12.5,
		cacheWritesPrice12h: 25, // $25.00 per million tokens (2.5x input price, 12h cache writes)
		cacheReadsPrice: 1.0,
		longContextPricing: {
			thresholdTokens: 272_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 1.5,
			cacheWritesPriceMultiplier: 2,
			cacheReadsPriceMultiplier: 2,
			appliesToServiceTiers: ["default", "flex", "priority"],
		},
		supportsTemperature: false,
		tiers: [
			{
				name: "flex",
				contextWindow: 1_050_000,
				inputPrice: 5.0,
				outputPrice: 25.0,
				cacheWritesPrice: 6.25,
				cacheReadsPrice: 0.5,
			},
			{
				name: "priority",
				contextWindow: 1_050_000,
				inputPrice: 20.0,
				outputPrice: 100.0,
				cacheWritesPrice: 25.0,
				cacheReadsPrice: 2.0,
			},
		],
		description: "GPT-6 Astra: OpenAI's most capable model for complex reasoning and end-to-end agentic work",
	},
	"gpt-6-sol": {
		maxTokens: 128000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "medium",
		inputPrice: 2.0,
		outputPrice: 10.0,
		cacheWritesPrice: 2.5,
		cacheWritesPrice12h: 5, // $5.00 per million tokens (2.5x input price, 12h cache writes)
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
				inputPrice: 1.0,
				outputPrice: 5.0,
				cacheWritesPrice: 1.25,
				cacheReadsPrice: 0.1,
			},
			{
				name: "priority",
				contextWindow: 1_050_000,
				inputPrice: 4.0,
				outputPrice: 20.0,
				cacheWritesPrice: 5.0,
				cacheReadsPrice: 0.4,
			},
		],
		description: "GPT-6 Sol: OpenAI's cost-efficient frontier model for complex coding and agentic workflows",
	},
	"gpt-6-luna": {
		maxTokens: 128000,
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
		cacheWritesPrice12h: 0.25, // $0.25 per million tokens (2.5x input price, 12h cache writes)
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
				outputPrice: 1.0,
				cacheWritesPrice: 0.25,
				cacheReadsPrice: 0.02,
			},
		],
		description: "GPT-6 Luna: The fastest, most affordable member of the GPT-6 family",
	},
	"gpt-5.6-sol": {
		// Pricing updated 2026-12-20 per https://developers.openai.com/api/docs/pricing
		maxTokens: 128000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "medium",
		inputPrice: 5.0,
		outputPrice: 30.0,
		cacheWritesPrice: 6.25,
		cacheWritesPrice12h: 12.5, // $12.50 per million tokens (2.5x input price, 12h cache writes)
		cacheReadsPrice: 0.5,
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
				inputPrice: 2.5,
				outputPrice: 15.0,
				cacheWritesPrice: 3.125,
				cacheWritesPrice12h: 6.25,
				cacheReadsPrice: 0.25,
			},
			{
				name: "priority",
				contextWindow: 1_050_000,
				inputPrice: 10.0,
				outputPrice: 60.0,
				cacheWritesPrice: 12.5,
				cacheWritesPrice12h: 25,
				cacheReadsPrice: 1.0,
			},
		],
		description: "GPT-5.6 Sol: OpenAI's flagship model for frontier reasoning, coding, and agentic workflows",
	},
	"gpt-5.6-terra": {
		maxTokens: 128000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "medium",
		inputPrice: 2.0,
		outputPrice: 12.0,
		cacheWritesPrice: 2.5,
		cacheWritesPrice12h: 5, // $5.00 per million tokens (2.5x input price, 12h cache writes)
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
				inputPrice: 1.0,
				outputPrice: 6.0,
				cacheWritesPrice: 1.25,
				cacheReadsPrice: 0.1,
			},
			{
				name: "priority",
				contextWindow: 1_050_000,
				inputPrice: 4.0,
				outputPrice: 24.0,
				cacheWritesPrice: 5.0,
				cacheReadsPrice: 0.4,
			},
		],
		description: "GPT-5.6 Terra: Balanced everyday model with GPT-5.5-competitive performance at 2x lower cost",
	},
	"gpt-5.6-luna": {
		maxTokens: 128000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh", "max"],
		reasoningEffort: "medium",
		inputPrice: 0.2,
		outputPrice: 1.2,
		cacheWritesPrice: 0.25,
		cacheWritesPrice12h: 0.5, // $0.50 per million tokens (2.5x input price, 12h cache writes)
		cacheReadsPrice: 0.02,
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
				inputPrice: 0.1,
				outputPrice: 0.6,
				cacheWritesPrice: 0.125,
				cacheReadsPrice: 0.01,
			},
			{
				name: "priority",
				contextWindow: 1_050_000,
				inputPrice: 0.4,
				outputPrice: 2.4,
				cacheWritesPrice: 0.5,
				cacheReadsPrice: 0.04,
			},
		],
		description: "GPT-5.6 Luna: The fastest, most affordable member of the GPT-5.6 family",
	},
	"gpt-5.1-codex-max": {
		// OpenAI shut this model down on July 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheRetention: "24h",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "xhigh",
		inputPrice: 1.25,
		outputPrice: 10.0,
		cacheReadsPrice: 0.125,
		supportsTemperature: false,
		tiers: [{ name: "priority", contextWindow: 400000, inputPrice: 2.5, outputPrice: 20.0, cacheReadsPrice: 0.25 }],
		description:
			"GPT-5.1 Codex Max: Our most intelligent coding model optimized for long-horizon, agentic coding tasks",
	},
	"gpt-5.5": {
		maxTokens: 128000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh"],
		reasoningEffort: "medium",
		inputPrice: 5.0,
		outputPrice: 30.0,
		cacheReadsPrice: 0.5,
		longContextPricing: {
			thresholdTokens: 272_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 1.5,
			appliesToServiceTiers: ["default", "flex"],
		},
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 1_050_000, inputPrice: 2.5, outputPrice: 15.0, cacheReadsPrice: 0.25 },
			{ name: "priority", contextWindow: 1_050_000, inputPrice: 12.5, outputPrice: 75.0, cacheReadsPrice: 1.25 },
		],
		description: "GPT-5.5: A new class of intelligence for coding and professional work",
	},
	// https://developers.openai.com/api/docs/models/gpt-5.5-pro
	// Responses API only. No cached-input discount, so no cache rates are set;
	// cached tokens bill at the input price.
	"gpt-5.5-pro": {
		maxTokens: 128_000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["medium", "high", "xhigh"],
		requiredReasoningEffort: true,
		reasoningEffort: "high",
		inputPrice: 30.0,
		outputPrice: 180.0,
		longContextPricing: {
			thresholdTokens: 272_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 1.5,
			appliesToServiceTiers: ["default"],
		},
		supportsTemperature: false,
		description:
			"GPT-5.5 Pro: Version of GPT-5.5 that uses more compute for smarter, more precise responses (Responses API only)",
	},
	"gpt-5.4": {
		maxTokens: 128000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh"],
		reasoningEffort: "none",
		inputPrice: 2.5,
		outputPrice: 15.0,
		cacheReadsPrice: 0.25,
		longContextPricing: {
			thresholdTokens: 272_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 1.5,
			appliesToServiceTiers: ["default", "flex"],
		},
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 1_050_000, inputPrice: 1.25, outputPrice: 7.5, cacheReadsPrice: 0.125 },
			{ name: "priority", contextWindow: 1_050_000, inputPrice: 5.0, outputPrice: 30.0, cacheReadsPrice: 0.5 },
		],
		description: "GPT-5.4: Our most capable model for professional work",
	},
	// https://developers.openai.com/api/docs/models/gpt-5.4-pro
	// Responses API only. No cached-input discount, so no cache rates are set;
	// cached tokens bill at the input price.
	"gpt-5.4-pro": {
		maxTokens: 128_000,
		contextWindow: 1_050_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["medium", "high", "xhigh"],
		requiredReasoningEffort: true,
		reasoningEffort: "medium",
		inputPrice: 30.0,
		outputPrice: 180.0,
		longContextPricing: {
			thresholdTokens: 272_000,
			inputPriceMultiplier: 2,
			outputPriceMultiplier: 1.5,
			appliesToServiceTiers: ["default"],
		},
		supportsTemperature: false,
		description:
			"GPT-5.4 Pro: Version of GPT-5.4 that uses more compute for smarter, more precise responses (Responses API only)",
	},
	"gpt-5.4-mini": {
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh"],
		reasoningEffort: "none",
		inputPrice: 0.75,
		outputPrice: 4.5,
		cacheReadsPrice: 0.075,
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 400000, inputPrice: 0.375, outputPrice: 2.25, cacheReadsPrice: 0.0375 },
			{ name: "priority", contextWindow: 400000, inputPrice: 1.5, outputPrice: 9.0, cacheReadsPrice: 0.15 },
		],
		description: "GPT-5.4 Mini: A faster, lower-cost GPT-5.4 model for coding and agentic workflows",
	},
	"gpt-5.4-nano": {
		// OpenAI deprecated this model; it shuts down April 1, 2027. Replaced by gpt-6-luna.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh"],
		reasoningEffort: "none",
		inputPrice: 0.2,
		outputPrice: 1.25,
		cacheReadsPrice: 0.02,
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [{ name: "flex", contextWindow: 400000, inputPrice: 0.1, outputPrice: 0.625, cacheReadsPrice: 0.01 }],
		description: "GPT-5.4 Nano: The smallest GPT-5.4 model for high-volume, low-latency tasks",
	},
	"gpt-5.2": {
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheRetention: "24h",
		supportsReasoningEffort: ["none", "low", "medium", "high", "xhigh"],
		reasoningEffort: "medium",
		inputPrice: 1.75,
		outputPrice: 14.0,
		cacheReadsPrice: 0.175,
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 400000, inputPrice: 0.875, outputPrice: 7.0, cacheReadsPrice: 0.0875 },
			{ name: "priority", contextWindow: 400000, inputPrice: 3.5, outputPrice: 28.0, cacheReadsPrice: 0.35 },
		],
		description: "GPT-5.2: Our flagship model for coding and agentic tasks across industries",
	},
	// https://developers.openai.com/api/docs/models/gpt-5.2-pro
	// Responses API only. Previous pro model; OpenAI recommends gpt-5.5-pro for
	// new configurations. No cached-input discount, so no cache rates are set.
	"gpt-5.2-pro": {
		maxTokens: 128_000,
		contextWindow: 400_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["medium", "high", "xhigh"],
		requiredReasoningEffort: true,
		reasoningEffort: "medium",
		inputPrice: 21.0,
		outputPrice: 168.0,
		supportsTemperature: false,
		description: "GPT-5.2 Pro: Previous pro model for complex professional work (Responses API only)",
	},
	"gpt-5.2-codex": {
		// OpenAI shut this model down on July 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheRetention: "24h",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "medium",
		inputPrice: 1.75,
		outputPrice: 14.0,
		cacheReadsPrice: 0.175,
		supportsTemperature: false,
		tiers: [{ name: "priority", contextWindow: 400000, inputPrice: 3.5, outputPrice: 28.0, cacheReadsPrice: 0.35 }],
		description:
			"GPT-5.2 Codex: Our most intelligent coding model optimized for long-horizon, agentic coding tasks",
	},
	"gpt-5.3-codex": {
		// OpenAI deprecated this model; it shuts down April 1, 2027. Replaced by gpt-6.2-sol.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheRetention: "24h",
		supportsReasoningEffort: ["low", "medium", "high", "xhigh"],
		reasoningEffort: "medium",
		inputPrice: 1.75,
		outputPrice: 14.0,
		cacheReadsPrice: 0.175,
		supportsTemperature: false,
		tiers: [{ name: "priority", contextWindow: 400000, inputPrice: 3.5, outputPrice: 28.0, cacheReadsPrice: 0.35 }],
		description:
			"GPT-5.3 Codex: Our most intelligent coding model optimized for long-horizon, agentic coding tasks",
	},
	"gpt-5.2-chat-latest": {
		// OpenAI shut this model down on August 10, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 16_384,
		contextWindow: 128_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.75,
		outputPrice: 14.0,
		cacheReadsPrice: 0.175,
		description: "GPT-5.2 Chat: Optimized for conversational AI and chat use cases",
	},
	"gpt-5.3-chat-latest": {
		// OpenAI shut this model down on August 10, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 16_384,
		contextWindow: 128_000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.75,
		outputPrice: 14.0,
		cacheReadsPrice: 0.175,
		description: "GPT-5.3 Chat: Optimized for conversational AI and chat use cases",
	},
	"gpt-5.1": {
		// OpenAI deprecated this model; it shuts down April 1, 2027. Replaced by gpt-6.2-sol.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheRetention: "24h",
		supportsReasoningEffort: ["none", "low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 1.25,
		outputPrice: 10.0,
		cacheReadsPrice: 0.125,
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 400000, inputPrice: 0.625, outputPrice: 5.0, cacheReadsPrice: 0.0625 },
			{ name: "priority", contextWindow: 400000, inputPrice: 2.5, outputPrice: 20.0, cacheReadsPrice: 0.25 },
		],
		description: "GPT-5.1: The best model for coding and agentic tasks across domains",
	},
	"gpt-5.1-codex": {
		// OpenAI shut this model down on July 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheRetention: "24h",
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 1.25,
		outputPrice: 10.0,
		cacheReadsPrice: 0.125,
		supportsTemperature: false,
		tiers: [{ name: "priority", contextWindow: 400000, inputPrice: 2.5, outputPrice: 20.0, cacheReadsPrice: 0.25 }],
		description: "GPT-5.1 Codex: A version of GPT-5.1 optimized for agentic coding in Codex",
	},
	"gpt-5.1-codex-mini": {
		// OpenAI shut this model down on July 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheRetention: "24h",
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 0.25,
		outputPrice: 2.0,
		cacheReadsPrice: 0.025,
		supportsTemperature: false,
		description: "GPT-5.1 Codex mini: A version of GPT-5.1 optimized for agentic coding in Codex",
	},
	"gpt-5": {
		// OpenAI shut this model down on December 11, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 1.25,
		outputPrice: 10.0,
		cacheReadsPrice: 0.125,
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 400000, inputPrice: 0.625, outputPrice: 5.0, cacheReadsPrice: 0.0625 },
			{ name: "priority", contextWindow: 400000, inputPrice: 2.5, outputPrice: 20.0, cacheReadsPrice: 0.25 },
		],
		description: "GPT-5: The best model for coding and agentic tasks across domains",
	},
	"gpt-5-mini": {
		// OpenAI shut this model down on December 11, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 0.25,
		outputPrice: 2.0,
		cacheReadsPrice: 0.025,
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 400000, inputPrice: 0.125, outputPrice: 1.0, cacheReadsPrice: 0.0125 },
			{ name: "priority", contextWindow: 400000, inputPrice: 0.45, outputPrice: 3.6, cacheReadsPrice: 0.045 },
		],
		description: "GPT-5 Mini: A faster, more cost-efficient version of GPT-5 for well-defined tasks",
	},
	"gpt-5-codex": {
		// OpenAI shut this model down on July 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 1.25,
		outputPrice: 10.0,
		cacheReadsPrice: 0.125,
		supportsTemperature: false,
		tiers: [{ name: "priority", contextWindow: 400000, inputPrice: 2.5, outputPrice: 20.0, cacheReadsPrice: 0.25 }],
		description: "GPT-5-Codex: A version of GPT-5 optimized for agentic coding in Codex",
	},
	"gpt-5-nano": {
		// OpenAI shut this model down on December 11, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 0.05,
		outputPrice: 0.4,
		cacheReadsPrice: 0.005,
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [{ name: "flex", contextWindow: 400000, inputPrice: 0.025, outputPrice: 0.2, cacheReadsPrice: 0.0025 }],
		description: "GPT-5 Nano: Fastest, most cost-efficient version of GPT-5",
	},
	"gpt-5-chat-latest": {
		// OpenAI shut this model down on July 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.25,
		outputPrice: 10.0,
		cacheReadsPrice: 0.125,
		description: "GPT-5 Chat: Optimized for conversational AI and non-reasoning tasks",
	},
	"gpt-4.1": {
		// OpenAI deprecated this model; it shuts down January 14, 2027. Replaced by gpt-6-luna.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 32_768,
		contextWindow: 1_047_576,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2,
		outputPrice: 8,
		cacheReadsPrice: 0.5,
		supportsTemperature: true,
		tiers: [
			{ name: "priority", contextWindow: 1_047_576, inputPrice: 3.5, outputPrice: 14.0, cacheReadsPrice: 0.875 },
		],
	},
	"gpt-4.1-mini": {
		// OpenAI deprecated this model; it shuts down January 14, 2027. Replaced by gpt-6-luna.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 32_768,
		contextWindow: 1_047_576,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.4,
		outputPrice: 1.6,
		cacheReadsPrice: 0.1,
		supportsTemperature: true,
		tiers: [
			{ name: "priority", contextWindow: 1_047_576, inputPrice: 0.7, outputPrice: 2.8, cacheReadsPrice: 0.175 },
		],
	},
	"gpt-4.1-nano": {
		// OpenAI shut this model down on October 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 32_768,
		contextWindow: 1_047_576,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.1,
		outputPrice: 0.4,
		cacheReadsPrice: 0.025,
		supportsTemperature: true,
		tiers: [
			{ name: "priority", contextWindow: 1_047_576, inputPrice: 0.2, outputPrice: 0.8, cacheReadsPrice: 0.05 },
		],
	},
	o3: {
		maxTokens: 100_000,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2.0,
		outputPrice: 8.0,
		cacheReadsPrice: 0.5,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 200_000, inputPrice: 1.0, outputPrice: 4.0, cacheReadsPrice: 0.25 },
			{ name: "priority", contextWindow: 200_000, inputPrice: 3.5, outputPrice: 14.0, cacheReadsPrice: 0.875 },
		],
	},
	"o3-high": {
		// OpenAI shut this model down on December 11, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 100_000,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2.0,
		outputPrice: 8.0,
		cacheReadsPrice: 0.5,
		reasoningEffort: "high",
		supportsTemperature: false,
	},
	"o3-low": {
		// OpenAI shut this model down on December 11, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 100_000,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2.0,
		outputPrice: 8.0,
		cacheReadsPrice: 0.5,
		reasoningEffort: "low",
		supportsTemperature: false,
	},
	"o4-mini": {
		// OpenAI shut this model down on October 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 100_000,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.1,
		outputPrice: 4.4,
		cacheReadsPrice: 0.275,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 200_000, inputPrice: 0.55, outputPrice: 2.2, cacheReadsPrice: 0.138 },
			{ name: "priority", contextWindow: 200_000, inputPrice: 2.0, outputPrice: 8.0, cacheReadsPrice: 0.5 },
		],
	},
	"o4-mini-high": {
		// OpenAI shut this model down on October 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 100_000,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.1,
		outputPrice: 4.4,
		cacheReadsPrice: 0.275,
		reasoningEffort: "high",
		supportsTemperature: false,
	},
	"o4-mini-low": {
		// OpenAI shut this model down on October 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 100_000,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.1,
		outputPrice: 4.4,
		cacheReadsPrice: 0.275,
		reasoningEffort: "low",
		supportsTemperature: false,
	},
	"o3-mini": {
		// OpenAI shut this model down on October 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 100_000,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 1.1,
		outputPrice: 4.4,
		cacheReadsPrice: 0.55,
		supportsReasoningEffort: ["low", "medium", "high"],
		reasoningEffort: "medium",
		supportsTemperature: false,
	},
	"o3-mini-high": {
		// OpenAI shut this model down on October 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 100_000,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 1.1,
		outputPrice: 4.4,
		cacheReadsPrice: 0.55,
		reasoningEffort: "high",
		supportsTemperature: false,
	},
	"o3-mini-low": {
		// OpenAI shut this model down on October 23, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 100_000,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 1.1,
		outputPrice: 4.4,
		cacheReadsPrice: 0.55,
		reasoningEffort: "low",
		supportsTemperature: false,
	},
	o1: {
		maxTokens: 100_000,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 15,
		outputPrice: 60,
		cacheReadsPrice: 7.5,
		supportsTemperature: false,
	},
	"o1-preview": {
		// OpenAI shut this model down on October 27, 2025.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 32_768,
		contextWindow: 128_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 15,
		outputPrice: 60,
		cacheReadsPrice: 7.5,
		supportsTemperature: false,
	},
	"o1-mini": {
		// OpenAI shut this model down on October 27, 2025.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 65_536,
		contextWindow: 128_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 1.1,
		outputPrice: 4.4,
		cacheReadsPrice: 0.55,
		supportsTemperature: false,
	},
	"gpt-4o": {
		// OpenAI deprecated this model; it shuts down January 14, 2027. Replaced by gpt-6-luna.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 16_384,
		contextWindow: 128_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 2.5,
		outputPrice: 10,
		cacheReadsPrice: 1.25,
		supportsTemperature: true,
		tiers: [
			{ name: "priority", contextWindow: 128_000, inputPrice: 4.25, outputPrice: 17.0, cacheReadsPrice: 2.125 },
		],
	},
	"gpt-4o-mini": {
		// OpenAI deprecated this model; it shuts down January 14, 2027. Replaced by gpt-6-luna.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 16_384,
		contextWindow: 128_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.15,
		outputPrice: 0.6,
		cacheReadsPrice: 0.075,
		supportsTemperature: true,
		tiers: [
			{ name: "priority", contextWindow: 128_000, inputPrice: 0.25, outputPrice: 1.0, cacheReadsPrice: 0.125 },
		],
	},
	"codex-mini-latest": {
		// OpenAI shut this model down on February 12, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 16_384,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 1.5,
		outputPrice: 6,
		cacheReadsPrice: 0.375,
		supportsTemperature: false,
		description:
			"Codex Mini: Cloud-based software engineering agent powered by codex-1, a version of o3 optimized for coding tasks. Trained with reinforcement learning to generate human-style code, adhere to instructions, and iteratively run tests.",
	},
	// Dated clones (snapshots) preserved for backward compatibility
	"gpt-5-2025-08-07": {
		// OpenAI shut this model down on December 11, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 1.25,
		outputPrice: 10.0,
		cacheReadsPrice: 0.125,
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 400000, inputPrice: 0.625, outputPrice: 5.0, cacheReadsPrice: 0.0625 },
			{ name: "priority", contextWindow: 400000, inputPrice: 2.5, outputPrice: 20.0, cacheReadsPrice: 0.25 },
		],
		description: "GPT-5: The best model for coding and agentic tasks across domains",
	},
	"gpt-5-mini-2025-08-07": {
		// OpenAI shut this model down on December 11, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 0.25,
		outputPrice: 2.0,
		cacheReadsPrice: 0.025,
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [
			{ name: "flex", contextWindow: 400000, inputPrice: 0.125, outputPrice: 1.0, cacheReadsPrice: 0.0125 },
			{ name: "priority", contextWindow: 400000, inputPrice: 0.45, outputPrice: 3.6, cacheReadsPrice: 0.045 },
		],
		description: "GPT-5 Mini: A faster, more cost-efficient version of GPT-5 for well-defined tasks",
	},
	"gpt-5-nano-2025-08-07": {
		// OpenAI shut this model down on December 11, 2026.
		// https://developers.openai.com/api/docs/deprecations
		deprecated: true,
		maxTokens: 128000,
		contextWindow: 400000,
		includedTools: ["apply_patch"],
		excludedTools: ["apply_diff", "write_to_file"],
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningEffort: ["minimal", "low", "medium", "high"],
		reasoningEffort: "medium",
		inputPrice: 0.05,
		outputPrice: 0.4,
		cacheReadsPrice: 0.005,
		supportsVerbosity: true,
		supportsTemperature: false,
		tiers: [{ name: "flex", contextWindow: 400000, inputPrice: 0.025, outputPrice: 0.2, cacheReadsPrice: 0.0025 }],
		description: "GPT-5 Nano: Fastest, most cost-efficient version of GPT-5",
	},
} as const satisfies Record<string, ModelInfo>

// `maxTokens` is intentionally omitted so that no max output token limit is sent to the
// provider by default.
export const openAiModelInfoSaneDefaults: ModelInfo = {
	contextWindow: 128_000,
	supportsImages: false,
	supportsPromptCache: false,
	inputPrice: 0,
	outputPrice: 0,
}

// https://learn.microsoft.com/en-us/azure/ai-services/openai/api-version-deprecation
// https://learn.microsoft.com/en-us/azure/ai-services/openai/reference#api-specs
export const azureOpenAiDefaultApiVersion = "2024-08-01-preview"

export const OPENAI_NATIVE_DEFAULT_TEMPERATURE = 0

export const OPENAI_AZURE_AI_INFERENCE_PATH = "/models/chat/completions"

/**
 * Returns true when the base URL belongs to Azure AI Inference.
 * These endpoints use the regular OpenAI client and expect a model identifier,
 * even when the Azure compatibility flag is enabled.
 */
export function isAzureAiInferenceBaseUrl(baseUrl?: string): boolean {
	try {
		const host = new URL(baseUrl ?? "").host
		return host.endsWith(".services.ai.azure.com")
	} catch {
		return false
	}
}

/**
 * Returns true when the base URL and/or flag indicate an Azure OpenAI endpoint.
 * Azure AI Inference endpoints (*.services.ai.azure.com) return false — the
 * backend routes those through the plain OpenAI client, not AzureOpenAI.
 */
export function isAzureOpenAiBaseUrl(baseUrl?: string, useAzure?: boolean): boolean {
	if (isAzureAiInferenceBaseUrl(baseUrl)) return false
	if (useAzure) return true

	try {
		const host = new URL(baseUrl ?? "").host
		return host === "azure.com" || host.endsWith(".azure.com")
	} catch {
		return false
	}
}

export const OPEN_AI_MODEL_ID_FIELD = "openAiModelId"

/**
 * Default for the OpenAI `openAiStrictToolSchemas` setting.
 * When true (default), non-MCP tools are sent with strict: true and their
 * schemas are normalized for OpenAI strict mode. Some OpenAI-compatible
 * proxies reject strict: true; set this to false for those endpoints.
 */
export const DEFAULT_OPEN_AI_STRICT_TOOL_SCHEMAS = true

/**
 * Default for the OpenAI Compatible "Include max output tokens" checkbox.
 * The settings UI and every request builder must read this so an unset
 * value is shown and sent the same way.
 */
export const DEFAULT_OPEN_AI_INCLUDE_MAX_TOKENS = true

const OPENAI_EXTRA_BODY_RESERVED_KEYS = [
	// Prototype-pollution defenses; remaining keys are request-owned, including tool-call protocol controls.
	"__proto__",
	"constructor",
	"prototype",
	"max_completion_tokens",
	"max_tokens",
	"messages",
	"model",
	"parallel_tool_calls",
	"reasoning",
	"reasoning_effort",
	"response_format",
	"stream",
	"stream_options",
	"temperature",
	"tool_choice",
	"tools",
] as const

type OpenAiExtraBodyParseResult =
	| { success: true; data: Record<string, unknown> }
	| {
			success: false
			reason: "invalidJson" | "objectRequired" | "reservedKeys"
			data: Record<string, unknown>
			reservedKeys?: string[]
	  }

export function parseOpenAiExtraBody(value: string | undefined): OpenAiExtraBodyParseResult {
	if (!value?.trim()) {
		return { success: true, data: {} }
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(value)
	} catch {
		return { success: false, reason: "invalidJson", data: {} }
	}

	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { success: false, reason: "objectRequired", data: {} }
	}

	const entries = Object.entries(parsed)
	const reservedKeys = entries
		.map(([key]) => key)
		.filter((key) => (OPENAI_EXTRA_BODY_RESERVED_KEYS as readonly string[]).includes(key))
	const data = Object.fromEntries(entries.filter(([key]) => !reservedKeys.includes(key)))

	if (reservedKeys.length > 0) {
		return { success: false, reason: "reservedKeys", reservedKeys, data }
	}

	return { success: true, data }
}

const openAiExtraBodySchema = z
	.string()
	.superRefine((value, ctx) => {
		const result = parseOpenAiExtraBody(value)
		if (!result.success) {
			ctx.addIssue({ code: "custom", message: result.reason })
		}
	})
	.optional()

export const openAiProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.openai,
	modelIdKey: OPEN_AI_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(OPEN_AI_MODEL_ID_FIELD),
	// OpenAI-compatible endpoints are fully user-configured, so there is no default.
	getDefaultModelId: () => NO_DEFAULT_MODEL_ID,
	schema: {
		...baseProviderSettingsShape,
		openAiBaseUrl: z.string().optional(),
		openAiApiKey: z.string().optional(),
		openAiR1FormatEnabled: z.boolean().optional(),
		openAiStrictToolSchemas: z.boolean().optional(),
		[OPEN_AI_MODEL_ID_FIELD]: z.string().optional(),
		openAiCustomModelInfo: modelInfoSchema.nullish(),
		openAiUseAzure: z.boolean().optional(),
		azureApiVersion: z.string().optional(),
		openAiStreamingEnabled: z.boolean().optional(),
		openAiUseResponsesApi: z.boolean().optional(),
		openAiHostHeader: z.string().optional(), // Keep temporarily for backward compatibility during migration.
		openAiHeaders: z.record(z.string(), z.string()).optional(),
		openAiExtraBody: openAiExtraBodySchema,
	},
})
