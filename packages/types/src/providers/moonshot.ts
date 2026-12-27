import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

// https://platform.moonshot.ai/
// https://platform.kimi.ai/docs/models
// https://platform.kimi.ai/docs/pricing/chat
export type MoonshotModelId = keyof typeof moonshotModels

export const moonshotDefaultModelId: MoonshotModelId = "kimi-k3.1-pro"

export const moonshotModels = {
	// kimi-k3.2-flash is not yet generally available on the Kimi API platform;
	// access requires contacting sales (same gated-entry convention as Anthropic's
	// gated model IDs). Cache writes bill by TTL like the rest of the K3 series,
	// so the write rates follow the series scheme (5m write = input price, 1h
	// write = 2x input) until the pricing table publishes model-specific rates.
	// https://platform.kimi.ai/docs/guide/kimi-k3-2-flash-quickstart
	"kimi-k3.2-flash": {
		maxTokens: 131_072, // Default max_completion_tokens (configurable up to 1,048,576)
		contextWindow: 1_048_576, // 1M tokens
		supportsImages: true, // Native visual understanding (text, image, video)
		supportsPromptCache: true, // Automatic TTL context caching (5m default, 1h selectable)
		supportsReasoningEffort: ["low", "medium", "high", "xhigh", "max"], // Always reasons; default "max"
		reasoningEffort: "max",
		preserveReasoning: true,
		inputPrice: 0.3, // $0.30 per million tokens (flat across the 1M window)
		outputPrice: 1.2, // $1.20 per million tokens
		cacheWritesPrice: 0.3, // $0.30 per million tokens (5m cache writes)
		cacheWritesPrice1h: 0.6, // $0.60 per million tokens (1h cache writes)
		cacheReadsPrice: 0.006, // $0.006 per million tokens (cache hit)
		defaultTemperature: 1.0, // temperature is fixed at 1.0
		description: `Kimi K3.2 Flash is Kimi's first Flash model, built for speed and cost efficiency on high-volume, latency-sensitive everyday workloads, with native image and video input and a 1M-token context window. Thinking is always enabled with configurable reasoning effort (low/medium/high/xhigh/max, default max). It is not yet generally available on the Kimi API platform; access requires contacting sales.`,
	},
	"kimi-k3.1-pro": {
		maxTokens: 131_072, // Default max_completion_tokens (configurable up to 1,048,576)
		contextWindow: 1_048_576, // 1M tokens
		supportsImages: true, // Native visual understanding (text, image, video)
		supportsPromptCache: true, // Automatic TTL context caching (5m default, 1h selectable)
		supportsReasoningEffort: ["low", "high", "max"], // Always reasons; default "max"
		reasoningEffort: "max",
		preserveReasoning: true,
		inputPrice: 2.0, // $2.00 per million tokens (cache miss)
		outputPrice: 10.0, // $10.00 per million tokens
		cacheWritesPrice: 2.0, // $2.00 per million tokens (5m cache writes)
		cacheWritesPrice1h: 4.0, // $4.00 per million tokens (1h cache writes)
		cacheReadsPrice: 0.2, // $0.20 per million tokens (cache hit)
		defaultTemperature: 1.0, // temperature is fixed at 1.0
		description: `Kimi K3.1 Pro is the first model of the K3.1 series and Kimi's most capable flagship to date: a 3T-class model with native visual understanding and a 1M-token context window, delivering substantial improvements in coding, 3D creation, and financial research and modeling. Thinking is always enabled with configurable reasoning effort (low/high/max, default max).`,
	},
	"kimi-k3.1-pro-highspeed": {
		maxTokens: 131_072, // Default max_completion_tokens (configurable up to 1,048,576)
		contextWindow: 1_048_576, // 1M tokens
		supportsImages: true, // Native visual understanding (text, image, video)
		supportsPromptCache: true, // Automatic TTL context caching (5m default, 1h selectable)
		supportsReasoningEffort: ["low", "high", "max"], // Always reasons; default "max"
		reasoningEffort: "max",
		preserveReasoning: true,
		inputPrice: 4.0, // $4.00 per million tokens (cache miss)
		outputPrice: 20.0, // $20.00 per million tokens
		cacheWritesPrice: 4.0, // $4.00 per million tokens (5m cache writes)
		cacheWritesPrice1h: 8.0, // $8.00 per million tokens (1h cache writes)
		cacheReadsPrice: 0.2, // $0.20 per million tokens (cache hit)
		defaultTemperature: 1.0, // temperature is fixed at 1.0
		description: `Kimi K3.1 Pro Highspeed is the high-speed variant of Kimi K3.1 Pro with the same intelligence and approximately 2-3x the output speed. Thinking is always enabled with configurable reasoning effort (low/high/max, default max).`,
	},
	"kimi-k3": {
		maxTokens: 131_072, // Default max_completion_tokens (configurable up to 1,048,576)
		contextWindow: 1_048_576, // 1M tokens
		supportsImages: true, // Native visual understanding (text, image, video)
		supportsPromptCache: true, // Automatic TTL context caching (5m default, 1h selectable)
		supportsReasoningEffort: ["low", "high", "max"], // Always reasons; default "max"
		reasoningEffort: "max",
		preserveReasoning: true,
		inputPrice: 3.0, // $3.00 per million tokens (cache miss)
		outputPrice: 15.0, // $15.00 per million tokens
		cacheWritesPrice: 3.0, // $3.00 per million tokens (5m cache writes)
		cacheWritesPrice1h: 6.0, // $6.00 per million tokens (1h cache writes)
		cacheReadsPrice: 0.3, // $0.30 per million tokens (cache hit)
		defaultTemperature: 1.0, // temperature is fixed at 1.0
		description: `Kimi K3 is Kimi's previous-generation flagship and the world's first open-source 3T-class model (2.8 trillion parameters), with native visual understanding and a 1M-token context window, designed for long-horizon coding, knowledge work, and deep reasoning. Thinking is always enabled with configurable reasoning effort (low/high/max, default max).`,
	},
	"kimi-k2-0711-preview": {
		// Moonshot retires the whole K2 series by the end of December 2026 and
		// already blocks it for newly registered users.
		// https://platform.kimi.ai/docs/pricing/chat
		deprecated: true,
		maxTokens: 32_000,
		contextWindow: 131_072,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 0.6, // $0.60 per million tokens (cache miss)
		outputPrice: 2.5, // $2.50 per million tokens
		cacheWritesPrice: 0, // $0 per million tokens (cache miss)
		cacheReadsPrice: 0.15, // $0.15 per million tokens (cache hit)
		description: `Kimi K2 is a state-of-the-art mixture-of-experts (MoE) language model with 32 billion activated parameters and 1 trillion total parameters.`,
	},
	"kimi-k2-0905-preview": {
		deprecated: true,
		maxTokens: 16384,
		contextWindow: 262144,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 0.6,
		outputPrice: 2.5,
		cacheReadsPrice: 0.15,
		description:
			"Kimi K2 model gets a new version update: Agentic coding: more accurate, better generalization across scaffolds. Frontend coding: improved aesthetics and functionalities on web, 3d, and other tasks. Context length: extended from 128k to 256k, providing better long-horizon support.",
	},
	"kimi-k2-turbo-preview": {
		deprecated: true,
		maxTokens: 32_000,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 2.4, // $2.40 per million tokens (cache miss)
		outputPrice: 10, // $10.00 per million tokens
		cacheWritesPrice: 0, // $0 per million tokens (cache miss)
		cacheReadsPrice: 0.6, // $0.60 per million tokens (cache hit)
		description: `Kimi K2 Turbo is a high-speed version of the state-of-the-art Kimi K2 mixture-of-experts (MoE) language model, with the same 32 billion activated parameters and 1 trillion total parameters, optimized for output speeds of up to 60 tokens per second, peaking at 100 tokens per second.`,
	},
	"kimi-k2-thinking": {
		deprecated: true,
		maxTokens: 16_000, // Recommended ≥ 16,000
		contextWindow: 262_144, // 262,144 tokens
		supportsImages: false, // Text-only (no image/vision support)
		supportsPromptCache: true,
		inputPrice: 0.6, // $0.60 per million tokens (cache miss)
		outputPrice: 2.5, // $2.50 per million tokens
		cacheWritesPrice: 0, // $0 per million tokens (cache miss)
		cacheReadsPrice: 0.15, // $0.15 per million tokens (cache hit)
		supportsTemperature: true, // Default temperature: 1.0
		preserveReasoning: true,
		defaultTemperature: 1.0,
		description: `The kimi-k2-thinking model is a general-purpose agentic reasoning model developed by Moonshot AI. Thanks to its strength in deep reasoning and multi-turn tool use, it can solve even the hardest problems.`,
	},
	"kimi-k2.5": {
		deprecated: true,
		maxTokens: 16_384,
		contextWindow: 262_144,
		supportsImages: true, // Supports text, image, and video input
		supportsPromptCache: true,
		inputPrice: 0.6, // $0.60 per million tokens (cache miss)
		outputPrice: 3.0, // $3.00 per million tokens
		cacheReadsPrice: 0.1, // $0.10 per million tokens (cache hit)
		supportsTemperature: true,
		defaultTemperature: 1.0,
		description:
			"Kimi K2.5 supports text, image, and video input, thinking and non-thinking modes, and dialogue and agent tasks. Context length 256k.",
	},
	"kimi-k2.6": {
		deprecated: true,
		maxTokens: 16_384,
		contextWindow: 262_144,
		supportsImages: true, // Native multimodal: text, image, video
		supportsPromptCache: true,
		inputPrice: 0.95, // $0.95 per million tokens (cache miss)
		outputPrice: 4.0, // $4.00 per million tokens
		cacheWritesPrice: 0, // $0 per million tokens (cache writes)
		cacheReadsPrice: 0.16, // $0.16 per million tokens (cache hit)
		description:
			"Kimi K2.6 is Kimi's latest and most intelligent model with stronger long-term code writing capabilities, improved instruction compliance, and self-correction. Native multimodal architecture supporting text, image, and video input. Context length 256k.",
	},
	"kimi-k2.7-code": {
		deprecated: true,
		maxTokens: 16_384,
		contextWindow: 262_144,
		supportsImages: true, // Native multimodal: text, image, video
		supportsPromptCache: true,
		inputPrice: 0.95, // $0.95 per million tokens (cache miss)
		outputPrice: 4.0, // $4.00 per million tokens
		cacheWritesPrice: 0, // $0 per million tokens (cache writes)
		cacheReadsPrice: 0.19, // $0.19 per million tokens (cache hit)
		description:
			"Kimi K2.7 Code is Kimi's most intelligent Coding model for higher success rates in long context programming tasks. Native multimodal architecture supporting text, image, and video input. Context length 256k.",
	},
	"kimi-k2.7-code-highspeed": {
		deprecated: true,
		maxTokens: 16_384,
		contextWindow: 262_144,
		supportsImages: true, // Native multimodal: text, image, video
		supportsPromptCache: true,
		inputPrice: 1.9, // $1.90 per million tokens (cache miss)
		outputPrice: 8.0, // $8.00 per million tokens
		cacheWritesPrice: 0, // $0 per million tokens (cache writes)
		cacheReadsPrice: 0.38, // $0.38 per million tokens (cache hit)
		description:
			"Kimi K2.7 Code HighSpeed is the high-speed version of Kimi K2.7 Code with output speed of approximately 180 Tokens/s (up to 260 Tokens/s in short context). Same model architecture, faster output. Context length 256k.",
	},
} as const satisfies Record<string, ModelInfo>

export const MOONSHOT_DEFAULT_TEMPERATURE = 0.6

export const moonshotProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.moonshot,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(API_MODEL_ID_FIELD),
	getDefaultModelId: () => moonshotDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		moonshotBaseUrl: z
			.union([z.literal("https://api.moonshot.ai/v1"), z.literal("https://api.moonshot.cn/v1")])
			.optional(),
		moonshotApiKey: z.string().optional(),
	},
})
