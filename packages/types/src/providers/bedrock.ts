import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

// https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html

export type BedrockModelId = keyof typeof bedrockModels

export const BedrockModelsMessageType = {
	requestBedrockModels: "requestBedrockModels",
	bedrockModels: "bedrockModels",
} as const

export interface BedrockCatalogEntry {
	arn: string
	name: string
	kind: "regional" | "geographic" | "global" | "application"
	/** The regions where AWS can process the requests of a geographic or application profile, from the ARNs of its models. */
	regions?: string[]
}

export const bedrockDefaultModelId: BedrockModelId = "anthropic.claude-sonnet-4-5-20250929-v1:0"

export const bedrockDefaultPromptRouterModelId: BedrockModelId = "anthropic.claude-3-sonnet-20240229-v1:0"

// US inference prices per million tokens. The registry entry uses Global prices.
export const BEDROCK_ERGO_US_PRICES = {
	inputPrice: 1.1,
	outputPrice: 3.3,
	cacheReadsPrice: 0.033,
	cacheWritesPrice: 1.375,
} satisfies Partial<ModelInfo>

export function getBedrockInferenceRegionPrefix(region?: string): string | undefined {
	return AWS_INFERENCE_PROFILE_MAPPING.find(([pattern]) => region?.startsWith(pattern))?.[1]
}

export type BedrockErgoRoute = {
	kind: "alias" | "profile" | "opaque"
	region: string | undefined
	requestId: string
	profile: "global" | "us" | undefined
	valid: boolean
}

// Save, requests, and prices use the same route. An opaque ARN does not identify its target profile.
export function resolveBedrockErgoRoute(options: {
	apiModelId?: string
	awsCustomArn?: string
	awsCustomArnBaseModelId?: string
	awsRegion?: string
	awsUseGlobalInference?: boolean
	awsUseCrossRegionInference?: boolean
}): BedrockErgoRoute | undefined {
	const arn = options.awsCustomArn?.trim()
	const modelId = arn ? resolveBedrockCustomArnBaseModelId(arn, options.awsCustomArnBaseModelId) : options.apiModelId
	if (modelId !== "amazon.ergo-1.0") return undefined

	const parts = arn?.split(":")
	const region = parts?.[3] || options.awsRegion
	if (!arn || isBedrockFoundationModelArn(arn)) {
		const profile = options.awsUseGlobalInference
			? "global"
			: options.awsUseCrossRegionInference && getBedrockInferenceRegionPrefix(region) === "us."
				? "us"
				: undefined
		return {
			kind: "alias",
			region,
			profile,
			valid: !!profile,
			requestId: profile ? `${profile}.amazon.ergo-1.0` : "amazon.ergo-1.0",
		}
	}

	const [resourceType, resourceId] = parts?.slice(5).join(":").split("/") ?? []
	const kind = resourceType === "inference-profile" ? "profile" : "opaque"
	const prefix = kind === "profile" ? resourceId?.split(".")[0] : undefined
	const profile = prefix === "us" || prefix === "global" ? prefix : undefined
	return { kind, region, profile, valid: true, requestId: arn }
}

// Regional prices are estimates only when an opaque ARN does not expose its target profile.
export function getBedrockModelInfoWithPrices(info: ModelInfo, route?: BedrockErgoRoute): ModelInfo {
	const useUsPrices =
		route?.profile === "us" || (route?.kind === "opaque" && getBedrockInferenceRegionPrefix(route.region) === "us.")
	return useUsPrices ? { ...info, ...BEDROCK_ERGO_US_PRICES } : info
}

// March, 12 2025 - updated prices to match US-West-2 list price shown at
// https://aws.amazon.com/bedrock/pricing, including older models that are part
// of the default prompt routers AWS enabled for GA of the promot router
// feature.
export const bedrockModels = {
	"anthropic.claude-sonnet-4-5-20250929-v1:0": {
		maxTokens: 64_000,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 3.75,
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3,
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
	},
	"anthropic.claude-sonnet-4-6": {
		maxTokens: 64_000,
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 3.0, // $3 per million input tokens (≤200K context)
		outputPrice: 15.0, // $15 per million output tokens (≤200K context)
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3, // $0.30 per million tokens
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		// Tiered pricing for extended context (requires beta flag 'context-1m-2025-08-07')
		tiers: [
			{
				contextWindow: 1_000_000, // 1M tokens with beta flag
				inputPrice: 6.0, // $6 per million input tokens (>200K context)
				outputPrice: 22.5, // $22.50 per million output tokens (>200K context)
				cacheWritesPrice: 7.5, // $7.50 per million tokens (>200K context)
				cacheWritesPrice1h: 12, // $12.00 per million tokens (2x tier input price, 1h cache writes)
				cacheReadsPrice: 0.6, // $0.60 per million tokens (>200K context)
			},
		],
	},
	"anthropic.claude-sonnet-5": {
		maxTokens: 128_000,
		supportsMaxTokens: true,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		inputPrice: 2.0, // $2 per million input tokens (introductory pricing through Aug 31, 2026)
		outputPrice: 10.0, // $10 per million output tokens (introductory pricing through Aug 31, 2026)
		cacheWritesPrice: 2.5, // $2.50 per million tokens (introductory pricing through Aug 31, 2026)
		cacheWritesPrice1h: 4, // $4.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.2, // $0.20 per million tokens (introductory pricing through Aug 31, 2026)
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description:
			"Claude Sonnet 5 is the best combination of speed and intelligence, optimized for coding, tool use, and agentic workflows.",
	},
	"anthropic.claude-sonnet-5-5": {
		maxTokens: 128_000,
		supportsMaxTokens: true,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		inputPrice: 2.0,
		outputPrice: 10.0,
		cacheWritesPrice: 2.5,
		cacheWritesPrice1h: 4,
		cacheReadsPrice: 0.1,
		minTokensPerCachePoint: 512,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description: "Claude Sonnet 5.5 is the best combination of speed and intelligence for everyday tasks.",
	},
	"anthropic.claude-sonnet-5-6": {
		maxTokens: 128_000,
		supportsMaxTokens: true,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		inputPrice: 2.0,
		outputPrice: 10.0,
		cacheWritesPrice: 2.5,
		cacheWritesPrice1h: 4,
		cacheReadsPrice: 0.1,
		minTokensPerCachePoint: 512,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description:
			"Claude Sonnet 5.6 is the best combination of speed and intelligence for everyday tasks, with always-on adaptive thinking.",
	},
	"amazon.nova-pro-v1:0": {
		maxTokens: 5000,
		contextWindow: 300_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.8,
		outputPrice: 3.2,
		cacheWritesPrice: 0.8, // per million tokens
		cacheReadsPrice: 0.2, // per million tokens
		minTokensPerCachePoint: 1,
		maxCachePoints: 1,
		cachableFields: ["system"],
	},
	"amazon.nova-pro-latency-optimized-v1:0": {
		maxTokens: 5000,
		contextWindow: 300_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 1.0,
		outputPrice: 4.0,
		cacheWritesPrice: 1.0, // per million tokens
		cacheReadsPrice: 0.25, // per million tokens
		description: "Amazon Nova Pro with latency optimized inference",
	},
	"amazon.nova-lite-v1:0": {
		maxTokens: 5000,
		contextWindow: 300_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.06,
		outputPrice: 0.24,
		cacheWritesPrice: 0.06, // per million tokens
		cacheReadsPrice: 0.015, // per million tokens
		minTokensPerCachePoint: 1,
		maxCachePoints: 1,
		cachableFields: ["system"],
	},
	"amazon.nova-2-lite-v1:0": {
		maxTokens: 65_535,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 0.33,
		outputPrice: 2.75,
		cacheWritesPrice: 0,
		cacheReadsPrice: 0.0825, // 75% less than input price
		minTokensPerCachePoint: 1,
		maxCachePoints: 1,
		cachableFields: ["system"],
		description: "Amazon Nova 2 Lite - Comparable to Claude Haiku 4.5",
	},
	"amazon.nova-micro-v1:0": {
		maxTokens: 5000,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 0.035,
		outputPrice: 0.14,
		cacheWritesPrice: 0.035, // per million tokens
		cacheReadsPrice: 0.00875, // per million tokens
		minTokensPerCachePoint: 1,
		maxCachePoints: 1,
		cachableFields: ["system"],
	},
	"amazon.ergo-1.0": {
		maxTokens: 131_072,
		contextWindow: 1_000_000,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 1,
		outputPrice: 3,
		cacheReadsPrice: 0.03,
		cacheWritesPrice: 1.25,
		// https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "tools"],
		description: "Amazon Ergo 1.0",
	},
	"anthropic.claude-sonnet-4-20250514-v1:0": {
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 3.75,
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3,
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
	},
	"anthropic.claude-opus-4-1-20250805-v1:0": {
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 15.0,
		outputPrice: 75.0,
		cacheWritesPrice: 18.75,
		cacheWritesPrice1h: 30, // $30.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 1.5,
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
	},
	"anthropic.claude-opus-4-6-v1": {
		maxTokens: 8192,
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 5.0, // $5 per million input tokens (≤200K context)
		outputPrice: 25.0, // $25 per million output tokens (≤200K context)
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheWritesPrice1h: 10, // $10.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		// Tiered pricing for extended context (requires beta flag 'context-1m-2025-08-07')
		tiers: [
			{
				contextWindow: 1_000_000, // 1M tokens with beta flag
				inputPrice: 10.0, // $10 per million input tokens (>200K context)
				outputPrice: 37.5, // $37.50 per million output tokens (>200K context)
				cacheWritesPrice: 12.5, // $12.50 per million tokens (>200K context)
				cacheWritesPrice1h: 20, // $20.00 per million tokens (2x tier input price, 1h cache writes)
				cacheReadsPrice: 1.0, // $1.00 per million tokens (>200K context)
			},
		],
	},
	"anthropic.claude-opus-4-7": {
		maxTokens: 128_000,
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 5.0, // $5 per million input tokens (≤200K context) — verify against Bedrock console
		outputPrice: 25.0, // $25 per million output tokens (≤200K context) — verify against Bedrock console
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheWritesPrice1h: 10, // $10.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		// Tiered pricing for extended context (requires beta flag 'context-1m-2025-08-07')
		tiers: [
			{
				contextWindow: 1_000_000, // 1M tokens with beta flag
				inputPrice: 10.0, // $10 per million input tokens (>200K context)
				outputPrice: 37.5, // $37.50 per million output tokens (>200K context)
				cacheWritesPrice: 12.5, // $12.50 per million tokens (>200K context)
				cacheWritesPrice1h: 20, // $20.00 per million tokens (2x tier input price, 1h cache writes)
				cacheReadsPrice: 1.0, // $1.00 per million tokens (>200K context)
			},
		],
	},
	"anthropic.claude-opus-4-8": {
		maxTokens: 128_000,
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 5.0, // $5 per million input tokens (≤200K context) — verify against Bedrock console
		outputPrice: 25.0, // $25 per million output tokens (≤200K context) — verify against Bedrock console
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheWritesPrice1h: 10, // $10.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		// Tiered pricing for extended context (requires beta flag 'context-1m-2025-08-07')
		// 4.8 inherits the same Bedrock pricing structure as 4.7 — no API breaking changes.
		// Adaptive thinking is the only supported reasoning mode (same as 4.7).
		tiers: [
			{
				contextWindow: 1_000_000, // 1M tokens with beta flag
				inputPrice: 10.0, // $10 per million input tokens (>200K context)
				outputPrice: 37.5, // $37.50 per million output tokens (>200K context)
				cacheWritesPrice: 12.5, // $12.50 per million tokens (>200K context)
				cacheWritesPrice1h: 20, // $20.00 per million tokens (2x tier input price, 1h cache writes)
				cacheReadsPrice: 1.0, // $1.00 per million tokens (>200K context)
			},
		],
	},
	"anthropic.claude-opus-5": {
		maxTokens: 128_000,
		supportsMaxTokens: true,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheWritesPrice1h: 10, // $10.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description: "Claude Opus 5 is Anthropic's most capable model for complex agentic coding and enterprise work.",
	},
	"anthropic.claude-opus-5-5": {
		// 128K max output tokens per the AWS Bedrock model card:
		// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-5-5.html
		maxTokens: 128_000,
		supportsMaxTokens: true,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		inputPrice: 4.0, // $4 per million input tokens
		outputPrice: 20.0, // $20 per million output tokens
		cacheWritesPrice: 5.0, // $5 per million tokens
		cacheWritesPrice1h: 8, // $8.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.2, // $0.20 per million tokens
		// The same Bedrock model card lists 512 as the minimum tokens per cache
		// checkpoint for Opus 5.5 (matching the Fable 5.1 entry below).
		minTokensPerCachePoint: 512,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description:
			"Claude Opus 5.5 is Anthropic's most capable model for complex agentic coding and enterprise work.",
	},
	"anthropic.claude-opus-5-6": {
		// Same limits and pricing structure as Opus 5.5 per Anthropic's pricing
		// page: 128K max output tokens, 1M native context window, and adaptive
		// thinking always on.
		// https://platform.claude.com/docs/en/about-claude/pricing
		maxTokens: 128_000,
		supportsMaxTokens: true,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		inputPrice: 4.0, // $4 per million input tokens
		outputPrice: 20.0, // $20 per million output tokens
		cacheWritesPrice: 5.0, // $5 per million tokens
		cacheWritesPrice1h: 8, // $8.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.2, // $0.20 per million tokens (5% of base input price)
		minTokensPerCachePoint: 512,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description:
			"Claude Opus 5.6 is Anthropic's most capable model for long-running agentic coding and knowledge work, with always-on adaptive thinking.",
	},
	"anthropic.claude-haiku-5-5": {
		// 128K max output tokens, 1M native context window, 512-token minimum per
		// cache checkpoint, and 4 max cache checkpoints per the AWS Bedrock model card:
		// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-5-5.html
		maxTokens: 128_000,
		supportsMaxTokens: true,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		// Standard pricing (prompts of 100,000 tokens or fewer) from Anthropic's
		// pricing page, which lists the same Claude list prices billed on Bedrock:
		// https://platform.claude.com/docs/en/about-claude/pricing
		// These fields price the standard tier only. This entry does not model
		// the tiered long-context rates that prompts over 100,000 tokens bill at.
		inputPrice: 0.1, // $0.10 per million input tokens
		outputPrice: 0.5, // $0.50 per million output tokens
		cacheWritesPrice: 0.125, // $0.125 per million tokens (5m cache writes)
		cacheWritesPrice1h: 0.2, // $0.20 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.01, // $0.01 per million tokens (cache hits / refreshes)
		// The same Bedrock model card lists 512 as the minimum tokens per cache
		// checkpoint for Haiku 5.5 (matching the Opus 5.5 entry above).
		minTokensPerCachePoint: 512,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description:
			"Claude Haiku 5.5 is the fastest, most efficient Claude 5.5 model, built for high-volume, latency-sensitive coding and agent work.",
	},
	"anthropic.claude-fable-5-2": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		inputPrice: 8.0,
		outputPrice: 40.0,
		cacheWritesPrice: 10,
		cacheWritesPrice1h: 16, // $16.00 per million tokens (1h cache writes)
		cacheReadsPrice: 0.2,
		minTokensPerCachePoint: 512,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description:
			"Claude Fable 5.2 is built for demanding reasoning and long-horizon agentic work, with always-on adaptive thinking.",
	},
	"anthropic.claude-mythos-5-2": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		inputPrice: 8.0,
		outputPrice: 40.0,
		cacheWritesPrice: 10,
		cacheWritesPrice1h: 16, // $16.00 per million tokens (1h cache writes)
		cacheReadsPrice: 0.2,
		minTokensPerCachePoint: 512,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description:
			"Claude Mythos 5.2 is the same model as Claude Fable 5.2 without the cyber and biology safeguards, for verified organizations doing cybersecurity and life sciences work.",
	},
	"anthropic.claude-fable-5-1": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		inputPrice: 10.0,
		outputPrice: 50.0,
		cacheWritesPrice: 12.5,
		cacheWritesPrice1h: 20, // $20.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.25,
		minTokensPerCachePoint: 512,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description:
			"Claude Fable 5.1 extends Fable 5 with stronger long-running agentic coding, multistep research, and document work.",
	},
	"anthropic.claude-fable-5": {
		maxTokens: 8192,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		inputPrice: 10.0,
		outputPrice: 50.0,
		cacheWritesPrice: 12.5,
		cacheWritesPrice1h: 20, // $20.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 1.0,
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
		description:
			"Claude Fable 5 is Anthropic's most capable widely released model for the most demanding reasoning and long-horizon agentic work.",
	},
	"anthropic.claude-opus-4-5-20251101-v1:0": {
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 5.0,
		outputPrice: 25.0,
		cacheWritesPrice: 6.25,
		cacheWritesPrice1h: 10, // $10.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.5,
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
	},
	"anthropic.claude-opus-4-20250514-v1:0": {
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 15.0,
		outputPrice: 75.0,
		cacheWritesPrice: 18.75,
		cacheWritesPrice1h: 30, // $30.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 1.5,
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
	},
	"anthropic.claude-3-7-sonnet-20250219-v1:0": {
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 3.75,
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3,
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
	},
	"anthropic.claude-3-5-sonnet-20241022-v2:0": {
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		inputPrice: 3.0,
		outputPrice: 15.0,
		cacheWritesPrice: 3.75,
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3,
		minTokensPerCachePoint: 1024,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
	},
	"anthropic.claude-3-5-haiku-20241022-v1:0": {
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		inputPrice: 0.8,
		outputPrice: 4.0,
		cacheWritesPrice: 1.0,
		cacheWritesPrice1h: 1.6, // $1.60 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.08,
		minTokensPerCachePoint: 2048,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
	},
	"anthropic.claude-haiku-4-5-20251001-v1:0": {
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		supportsReasoningBudget: true,
		inputPrice: 1.0,
		outputPrice: 5.0,
		cacheWritesPrice: 1.25, // 5m cache writes
		cacheWritesPrice1h: 2, // $2.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.1, // cache hits / refreshes
		minTokensPerCachePoint: 2048,
		maxCachePoints: 4,
		cachableFields: ["system", "messages", "tools"],
	},
	"anthropic.claude-3-5-sonnet-20240620-v1:0": {
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 3.0,
		outputPrice: 15.0,
	},
	"anthropic.claude-3-opus-20240229-v1:0": {
		maxTokens: 4096,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 15.0,
		outputPrice: 75.0,
	},
	"anthropic.claude-3-sonnet-20240229-v1:0": {
		maxTokens: 4096,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 3.0,
		outputPrice: 15.0,
	},
	"anthropic.claude-3-haiku-20240307-v1:0": {
		maxTokens: 4096,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.25,
		outputPrice: 1.25,
	},
	"deepseek.r1-v1:0": {
		maxTokens: 32_768,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 1.35,
		outputPrice: 5.4,
	},
	"openai.gpt-oss-20b-1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.5,
		outputPrice: 1.5,
		description: "GPT-OSS 20B - Optimized for low latency and local/specialized use cases",
	},
	"openai.gpt-oss-120b-1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 2.0,
		outputPrice: 6.0,
		description: "GPT-OSS 120B - Production-ready, general-purpose, high-reasoning model",
	},
	"meta.llama3-3-70b-instruct-v1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.72,
		outputPrice: 0.72,
		description: "Llama 3.3 Instruct (70B)",
	},
	"meta.llama3-2-90b-instruct-v1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.72,
		outputPrice: 0.72,
		description: "Llama 3.2 Instruct (90B)",
	},
	"meta.llama3-2-11b-instruct-v1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: true,
		supportsPromptCache: false,
		inputPrice: 0.16,
		outputPrice: 0.16,
		description: "Llama 3.2 Instruct (11B)",
	},
	"meta.llama3-2-3b-instruct-v1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.15,
		outputPrice: 0.15,
		description: "Llama 3.2 Instruct (3B)",
	},
	"meta.llama3-2-1b-instruct-v1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.1,
		outputPrice: 0.1,
		description: "Llama 3.2 Instruct (1B)",
	},
	"meta.llama3-1-405b-instruct-v1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 2.4,
		outputPrice: 2.4,
		description: "Llama 3.1 Instruct (405B)",
	},
	"meta.llama3-1-70b-instruct-v1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.72,
		outputPrice: 0.72,
		description: "Llama 3.1 Instruct (70B)",
	},
	"meta.llama3-1-70b-instruct-latency-optimized-v1:0": {
		maxTokens: 8192,
		contextWindow: 128_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.9,
		outputPrice: 0.9,
		description: "Llama 3.1 Instruct (70B) (w/ latency optimized inference)",
	},
	"meta.llama3-1-8b-instruct-v1:0": {
		maxTokens: 8192,
		contextWindow: 8_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.22,
		outputPrice: 0.22,
		description: "Llama 3.1 Instruct (8B)",
	},
	"meta.llama3-70b-instruct-v1:0": {
		maxTokens: 2048,
		contextWindow: 8_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 2.65,
		outputPrice: 3.5,
	},
	"meta.llama3-8b-instruct-v1:0": {
		maxTokens: 2048,
		contextWindow: 4_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.3,
		outputPrice: 0.6,
	},
	"amazon.titan-text-lite-v1:0": {
		maxTokens: 4096,
		contextWindow: 8_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.15,
		outputPrice: 0.2,
		description: "Amazon Titan Text Lite",
	},
	"amazon.titan-text-express-v1:0": {
		maxTokens: 4096,
		contextWindow: 8_000,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.2,
		outputPrice: 0.6,
		description: "Amazon Titan Text Express",
	},
	"moonshot.kimi-k2-thinking": {
		maxTokens: 32_000,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		preserveReasoning: true,
		inputPrice: 0.6,
		outputPrice: 2.5,
		description: "Kimi K2 Thinking (1T parameter MoE model with 32B active parameters)",
	},
	"minimax.minimax-m2": {
		maxTokens: 16_384,
		contextWindow: 196_608,
		supportsImages: false,
		supportsPromptCache: false,
		preserveReasoning: true,
		inputPrice: 0.3,
		outputPrice: 1.2,
		description: "MiniMax M2 (230B parameter MoE model with 10B active parameters)",
	},
	"qwen.qwen3-next-80b-a3b": {
		maxTokens: 8192,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.15,
		outputPrice: 1.2,
		description: "Qwen3 Next 80B (MoE model with 3B active parameters)",
	},
	"qwen.qwen3-coder-480b-a35b-v1:0": {
		maxTokens: 8192,
		contextWindow: 262_144,
		supportsImages: false,
		supportsPromptCache: false,
		inputPrice: 0.45,
		outputPrice: 1.8,
		description: "Qwen3 Coder 480B (MoE model with 35B active parameters)",
	},
} as const satisfies Record<string, ModelInfo>

export const BEDROCK_DEFAULT_TEMPERATURE = 0.3

export const BEDROCK_MAX_TOKENS = 4096

export const BEDROCK_DEFAULT_CONTEXT = 128_000

// Amazon Bedrock Inference Profile mapping based on official documentation
// https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html
// This mapping is pre-ordered by pattern length (descending) to ensure more specific patterns match first
export const AWS_INFERENCE_PROFILE_MAPPING: Array<[string, string]> = [
	// Australia regions (Sydney and Melbourne) → au. inference profile (most specific - 14 chars)
	["ap-southeast-2", "au."],
	["ap-southeast-4", "au."],
	// Japan regions (Tokyo and Osaka) → jp. inference profile (13 chars)
	["ap-northeast-", "jp."],
	// US GovCloud regions → us-gov. inference profile (7 chars)
	["us-gov-", "us-gov."],
	// Americas regions → us. inference profile (3 chars)
	["us-", "us."],
	// Europe regions → eu. inference profile (3 chars)
	["eu-", "eu."],
	// Asia Pacific regions → apac. inference profile (3 chars)
	["ap-", "apac."],
	// Canada regions → ca. inference profile (3 chars)
	["ca-", "ca."],
	// South America regions → sa. inference profile (3 chars)
	["sa-", "sa."],
]

// Amazon Bedrock supported regions for the regions dropdown
// Based on official AWS documentation
export const BEDROCK_REGIONS = [
	{ value: "us-east-1", label: "us-east-1" },
	{ value: "us-east-2", label: "us-east-2" },
	{ value: "us-west-1", label: "us-west-1" },
	{ value: "us-west-2", label: "us-west-2" },
	{ value: "ap-northeast-1", label: "ap-northeast-1" },
	{ value: "ap-northeast-2", label: "ap-northeast-2" },
	{ value: "ap-northeast-3", label: "ap-northeast-3" },
	{ value: "ap-south-1", label: "ap-south-1" },
	{ value: "ap-south-2", label: "ap-south-2" },
	{ value: "ap-southeast-1", label: "ap-southeast-1" },
	{ value: "ap-southeast-2", label: "ap-southeast-2" },
	{ value: "ap-east-1", label: "ap-east-1" },
	{ value: "eu-central-1", label: "eu-central-1" },
	{ value: "eu-central-2", label: "eu-central-2" },
	{ value: "eu-west-1", label: "eu-west-1" },
	{ value: "eu-west-2", label: "eu-west-2" },
	{ value: "eu-west-3", label: "eu-west-3" },
	{ value: "eu-north-1", label: "eu-north-1" },
	{ value: "eu-south-1", label: "eu-south-1" },
	{ value: "eu-south-2", label: "eu-south-2" },
	{ value: "ca-central-1", label: "ca-central-1" },
	{ value: "sa-east-1", label: "sa-east-1" },
	{ value: "us-gov-east-1", label: "us-gov-east-1" },
	{ value: "us-gov-west-1", label: "us-gov-west-1" },
].sort((a, b) => a.value.localeCompare(b.value))

export const BEDROCK_1M_CONTEXT_MODEL_IDS = [
	"anthropic.claude-sonnet-4-20250514-v1:0",
	"anthropic.claude-sonnet-4-5-20250929-v1:0",
	"anthropic.claude-sonnet-4-6",
	"anthropic.claude-opus-4-6-v1",
	"anthropic.claude-opus-4-7",
	"anthropic.claude-opus-4-8",
] as const

// Amazon Bedrock models whose adaptive thinking is on by default and must be
// turned off with an explicit `thinking: { type: "disabled" }`. Adaptive-only
// models reject that field with a 400. This includes Fable 5 through 5.2,
// Mythos 5.2, Opus 5.5 and 5.6, and Sonnet 5.6.
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-5.html
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-opus-5.html
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-haiku-5-5.html
export const BEDROCK_THINKING_DISABLE_MODEL_IDS = [
	"anthropic.claude-sonnet-5",
	"anthropic.claude-opus-5",
	// Unlike adaptive-only Opus 5.5, Haiku 5.5 accepts an explicit
	// `thinking: { type: "disabled" }` and turns its default adaptive thinking
	// off. AWS caps effort at "high" while thinking is disabled.
	// https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-adaptive-thinking.html
	"anthropic.claude-haiku-5-5",
] as const

// Amazon Bedrock models that support Global Inference profiles
// AWS supports Global Inference for:
// - Amazon Ergo 1.0
// - Claude Sonnet 4
// - Claude Sonnet 4.5
// - Claude Sonnet 4.6
// - Claude Sonnet 5
// - Claude Sonnet 5.5
// - Claude Sonnet 5.6
// - Claude Haiku 4.5
// - Claude Opus 4.5
// - Claude Opus 4.6
// - Claude Opus 4.7
// - Claude Opus 5
// - Claude Opus 5.5
// - Claude Opus 5.6
// - Claude Haiku 5.5
// - Claude Fable 5, 5.1, and 5.2 and Claude Mythos 5.2 (cross-region inference
//   only — can only be used through an inference profile)
export const BEDROCK_GLOBAL_INFERENCE_MODEL_IDS = [
	"amazon.ergo-1.0",
	"anthropic.claude-sonnet-4-20250514-v1:0",
	"anthropic.claude-sonnet-4-5-20250929-v1:0",
	"anthropic.claude-sonnet-4-6",
	"anthropic.claude-sonnet-5",
	"anthropic.claude-sonnet-5-5",
	"anthropic.claude-sonnet-5-6",
	"anthropic.claude-haiku-4-5-20251001-v1:0",
	"anthropic.claude-opus-4-5-20251101-v1:0",
	"anthropic.claude-opus-4-6-v1",
	"anthropic.claude-opus-4-7",
	"anthropic.claude-opus-4-8",
	"anthropic.claude-opus-5",
	"anthropic.claude-opus-5-5",
	"anthropic.claude-opus-5-6",
	"anthropic.claude-haiku-5-5",
	"anthropic.claude-fable-5-2",
	"anthropic.claude-mythos-5-2",
	"anthropic.claude-fable-5-1",
	"anthropic.claude-fable-5",
] as const

// Amazon Bedrock Service Tier types
export type BedrockServiceTier = "STANDARD" | "FLEX" | "PRIORITY"

// Models that support service tiers based on AWS documentation
// https://docs.aws.amazon.com/bedrock/latest/userguide/service-tiers-inference.html
export const BEDROCK_SERVICE_TIER_MODEL_IDS = [
	// Amazon Nova models
	"amazon.nova-lite-v1:0",
	"amazon.nova-2-lite-v1:0",
	"amazon.nova-pro-v1:0",
	"amazon.nova-pro-latency-optimized-v1:0",
	// DeepSeek models
	"deepseek.r1-v1:0",
	// Qwen models
	"qwen.qwen3-next-80b-a3b",
	"qwen.qwen3-coder-480b-a35b-v1:0",
	// OpenAI GPT-OSS models
	"openai.gpt-oss-20b-1:0",
	"openai.gpt-oss-120b-1:0",
] as const

// Service tier pricing multipliers
export const BEDROCK_SERVICE_TIER_PRICING = {
	STANDARD: 1.0, // Base price
	FLEX: 0.5, // 50% discount from standard
	PRIORITY: 1.75, // 75% premium over standard
} as const

/** Removes a geographic or global inference-profile prefix, for example `eu.` or `global.`. */
export function stripBedrockInferencePrefix(modelId: string): string {
	// Zoo Code used "ug." for GovCloud before AWS's "us-gov.", so a model ID with "ug." still works.
	if (modelId === "in.anthropic.claude-sonnet-5-6") return modelId.slice(3)
	const prefix = ["global.", "ug.", ...AWS_INFERENCE_PROFILE_MAPPING.map(([, prefix]) => prefix)].find((prefix) =>
		modelId.startsWith(prefix),
	)
	return prefix ? modelId.slice(prefix.length) : modelId
}

// The AWS model cards name US and Global profiles for both models, and India for Sonnet.
// They show GovCloud geographic availability without naming a GovCloud profile ID.
function isBedrockClaude56(modelId: string): boolean {
	return modelId === "anthropic.claude-opus-5-6" || modelId === "anthropic.claude-sonnet-5-6"
}

/** Resolve the bundled model selection without silently opting into a routing geography. */
export function getBedrockInferenceModelId(
	modelId: string,
	region?: string,
	crossRegion?: boolean,
	global?: boolean,
): string | undefined {
	modelId = stripBedrockInferencePrefix(modelId)
	const requiresProfile = isBedrockClaude56(modelId)
	if (requiresProfile && region?.startsWith("us-gov-")) return undefined
	if (global && BEDROCK_GLOBAL_INFERENCE_MODEL_IDS.some((id) => id === modelId)) {
		return `global.${modelId}`
	}
	const prefix = crossRegion ? getBedrockInferenceRegionPrefix(region) : undefined
	if (requiresProfile) {
		if (prefix === "us." || prefix === "ca.") return `us.${modelId}`
		if (
			crossRegion &&
			modelId === "anthropic.claude-sonnet-5-6" &&
			(region === "ap-south-1" || region === "ap-south-2")
		) {
			return `in.${modelId}`
		}
		return undefined
	}
	return prefix ? `${prefix}${modelId}` : modelId
}

/**
 * The model ID or ARN that the handler sends to Bedrock. The settings preview uses the same function.
 * Returns undefined while the custom ARN is empty or when a bundled inference route is invalid.
 */
export function resolveBedrockRequestModelId(
	options: Parameters<typeof resolveBedrockErgoRoute>[0],
): string | undefined {
	const customArn = options.awsCustomArn?.trim()
	if (!customArn && options.apiModelId === "custom-arn") return undefined
	const ergoRoute = resolveBedrockErgoRoute(options)
	if (ergoRoute) return ergoRoute.valid ? ergoRoute.requestId : undefined
	if (customArn) {
		// A custom ARN controls routing; a foundation-model ARN sends the model it names.
		return isBedrockFoundationModelArn(customArn) ? customArn.split(":foundation-model/")[1] : customArn
	}
	return getBedrockInferenceModelId(
		options.apiModelId || bedrockDefaultModelId,
		options.awsRegion,
		options.awsUseCrossRegionInference,
		options.awsUseGlobalInference,
	)
}

/** Identifies why a bundled Claude 5.6 route is invalid. */
export function getBedrockInferenceRoutingHint(
	options: Parameters<typeof resolveBedrockRequestModelId>[0],
): "govcloudArn" | "enableInference" | "enableGlobal" | undefined {
	const modelId = options.apiModelId ?? ""
	if (options.awsCustomArn?.trim() || !isBedrockClaude56(stripBedrockInferencePrefix(modelId))) {
		return undefined
	}
	if (resolveBedrockRequestModelId(options)) return undefined
	if (options.awsRegion?.startsWith("us-gov-")) {
		return "govcloudArn"
	}
	if (getBedrockInferenceModelId(modelId, options.awsRegion, true)) {
		return "enableInference"
	}
	return "enableGlobal"
}

const isBedrockModelId = (id: string): id is BedrockModelId => Object.prototype.hasOwnProperty.call(bedrockModels, id)

/** Stored in `awsCustomArnBaseModelId` when the user explicitly chooses "Other" for a custom ARN. */
export const BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL = "other"

export const isBedrockFoundationModelArn = (arn: string | undefined): boolean =>
	!!arn && /^arn:[^:]+:bedrock:[^:]+:[^:]*:foundation-model\//.test(arn.trim())

/**
 * Resolves the registry model a custom ARN points to:
 * - a foundation-model ARN always resolves to the model it names, because that model is invoked;
 * - an explicit "Other" choice resolves to undefined, even when the ARN names a model;
 * - otherwise the user's choice when it is a known model, then a model named at the end of the ARN
 *   (e.g. `inference-profile/us.anthropic.claude-opus-4-8`).
 * Returns undefined when the model is unknown (e.g. application inference profiles).
 */
export const resolveBedrockCustomArnBaseModelId = (
	customArn: string | undefined,
	baseModelId: string | undefined,
): BedrockModelId | undefined => {
	const arn = customArn?.trim()
	const namedModelId = arn
		? (Object.keys(bedrockModels) as BedrockModelId[]).find(
				(id) => arn.endsWith(`/${id}`) || arn.endsWith(`.${id}`),
			)
		: undefined

	if (isBedrockFoundationModelArn(arn)) {
		return namedModelId
	}

	if (baseModelId === BEDROCK_CUSTOM_ARN_OTHER_BASE_MODEL) {
		return undefined
	}

	return baseModelId && isBedrockModelId(baseModelId) ? baseModelId : namedModelId
}

export const bedrockProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.bedrock,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(API_MODEL_ID_FIELD),
	getDefaultModelId: () => bedrockDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		awsAccessKey: z.string().optional(),
		awsSecretKey: z.string().optional(),
		awsSessionToken: z.string().optional(),
		awsRegion: z.string().optional(),
		awsUseCrossRegionInference: z.boolean().optional(),
		awsUseGlobalInference: z.boolean().optional(), // Enable Global Inference profile routing when supported
		awsUsePromptCache: z.boolean().optional(),
		awsProfile: z.string().optional(),
		awsUseProfile: z.boolean().optional(),
		awsApiKey: z.string().optional(),
		awsUseApiKey: z.boolean().optional(),
		awsCustomArn: z.string().optional(),
		awsCustomArnBaseModelId: z.string().optional(), // Registry model a custom ARN points to; drives capabilities and pricing
		awsModelContextWindow: z.number().optional(),
		awsBedrockEndpointEnabled: z.boolean().optional(),
		awsBedrockEndpoint: z.string().optional(),
		awsBedrock1MContext: z.boolean().optional(), // Enable 'context-1m-2025-08-07' beta for 1M context window.
		awsBedrockServiceTier: z.enum(["STANDARD", "FLEX", "PRIORITY"]).optional(), // AWS Bedrock service tier selection
	},
})
