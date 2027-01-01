import { z } from "zod"

import { type ModelInfo } from "../model.js"
import { providerIdentifiers } from "../provider-identifiers.js"
import {
	API_MODEL_ID_FIELD,
	apiModelIdProviderModelShape,
	createModelIdAccessor,
	createProviderDefinition,
} from "./common.js"

// https://docs.anthropic.com/en/docs/about-claude/models
// https://platform.claude.com/docs/en/about-claude/pricing

// Every entry here is an Anthropic-hosted Claude model, and 1h cache writes are GA
// on all active Claude models, so each one advertises both TTL classes. The 5m class
// is the vendor default and is never emitted explicitly (ADR-0006 I3).
export type AnthropicModelId = keyof typeof anthropicModels
export const anthropicDefaultModelId: AnthropicModelId = "claude-sonnet-5-6"
export const ANTHROPIC_API_PROTOCOL = "anthropic"

export const anthropicModels = {
	"claude-sonnet-4-6": {
		maxTokens: 64_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 3.0, // $3 per million input tokens (≤200K context)
		outputPrice: 15.0, // $15 per million output tokens (≤200K context)
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3, // $0.30 per million tokens
		supportsReasoningBudget: true,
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
	"claude-sonnet-5": {
		maxTokens: 128_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 2.0, // $2 per million input tokens (standard price since launch; the scheduled increase did not happen)
		outputPrice: 10.0, // $10 per million output tokens (standard price since launch; the scheduled increase did not happen)
		cacheWritesPrice: 2.5, // $2.50 per million tokens (5m cache writes)
		cacheWritesPrice1h: 4, // $4.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.2, // $0.20 per million tokens (10% of base input price)
		// Sonnet 5 uses the same adaptive-thinking / binary-toggle convention as
		// Opus 4.7+ and Fable 5 on the direct Anthropic provider path. Manual
		// extended thinking (budget_tokens) is removed and returns a 400, and
		// setting sampling parameters (temperature/top_p/top_k) returns a 400.
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Sonnet 5 is the best combination of speed and intelligence, optimized for coding, tool use, and agentic workflows.",
	},
	"claude-sonnet-5-5": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 2.0,
		outputPrice: 10.0,
		cacheWritesPrice: 2.5,
		cacheWritesPrice1h: 4,
		cacheReadsPrice: 0.1,
		// Sonnet 5.5 always uses adaptive thinking and rejects manual budget_tokens
		// and sampling parameters.
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description: "Claude Sonnet 5.5 is the best combination of speed and intelligence for everyday tasks.",
	},
	"claude-sonnet-5-6": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 2.0, // $2 per million input tokens
		outputPrice: 10.0, // $10 per million output tokens
		cacheWritesPrice: 2.5, // $2.50 per million tokens (5m cache writes)
		cacheWritesPrice1h: 4, // $4.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.1, // $0.10 per million tokens (5% of base input price)
		// Sonnet 5.6 always uses adaptive thinking and rejects manual budget_tokens
		// and sampling parameters. The default effort is medium.
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Sonnet 5.6 is the best combination of speed and intelligence for everyday tasks, with always-on adaptive thinking.",
	},
	"claude-sonnet-4-5": {
		// Retired from the Anthropic API on 2026-11-30.
		deprecated: true,
		maxTokens: 64_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 3.0, // $3 per million input tokens (≤200K context)
		outputPrice: 15.0, // $15 per million output tokens (≤200K context)
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3, // $0.30 per million tokens
		supportsReasoningBudget: true,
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
	"claude-sonnet-4-20250514": {
		// Retired from the Anthropic API on 2026-06-15.
		deprecated: true,
		maxTokens: 64_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag 'context-1m-2025-08-07'
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 3.0, // $3 per million input tokens (≤200K context)
		outputPrice: 15.0, // $15 per million output tokens (≤200K context)
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3, // $0.30 per million tokens
		supportsReasoningBudget: true,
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
	"claude-opus-4-6": {
		maxTokens: 128_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 200_000, // Default 200K, extendable to 1M with beta flag
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 5.0, // $5 per million input tokens (≤200K context)
		outputPrice: 25.0, // $25 per million output tokens (≤200K context)
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheWritesPrice1h: 10, // $10.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		supportsReasoningBudget: true,
		// Tiered pricing for extended context (requires beta flag)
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
	"claude-opus-4-7": {
		maxTokens: 128_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheWritesPrice1h: 10, // $10.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		// Keep the hybrid-reasoning capability so Anthropic token-cap handling and
		// stored max-token overrides behave the same as before.
		supportsReasoningBudget: true,
		// Direct Anthropic Opus 4.7 no longer accepts budget-token thinking payloads,
		// so the UI should still present a simple on/off toggle on this provider path.
		supportsReasoningBinary: true,
		supportsTemperature: false,
	},
	"claude-opus-4-8": {
		maxTokens: 128_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 1_000_000, // 1M context window native (no beta header required, same as 4.7)
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 5.0, // $5 per million input tokens (regular tier)
		outputPrice: 25.0, // $25 per million output tokens (regular tier)
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheWritesPrice1h: 10, // $10.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		// 4.8 inherits the adaptive-thinking model introduced in 4.7 — no breaking
		// API changes. supportsReasoningBudget is kept true so the existing token-cap
		// handling and max-token overrides behave identically.
		supportsReasoningBudget: true,
		// 4.8 still rejects budget_tokens-style thinking payloads, so the UI must
		// expose reasoning as a binary on/off toggle on this provider path.
		supportsReasoningBinary: true,
		supportsTemperature: false,
	},
	"claude-opus-5": {
		maxTokens: 128_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheWritesPrice1h: 10, // $10.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		// Opus 5 uses the same adaptive-thinking / binary-toggle convention as
		// Opus 4.7+ and Sonnet 5 on the direct Anthropic provider path. Manual
		// extended thinking (budget_tokens) is removed and returns a 400, and
		// setting sampling parameters (temperature/top_p/top_k) returns a 400.
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description: "Claude Opus 5 is Anthropic's most capable model for complex agentic coding and enterprise work.",
	},
	"claude-opus-5-5": {
		maxTokens: 128_000,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 4.0, // $4 per million input tokens
		outputPrice: 20.0, // $20 per million output tokens
		cacheWritesPrice: 5.0, // $5 per million tokens
		cacheWritesPrice1h: 8, // $8.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.2, // $0.20 per million tokens
		// Opus 5.5 always uses adaptive thinking and rejects manual budget_tokens.
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Opus 5.5 is Anthropic's most capable model for complex agentic coding and enterprise work.",
	},
	"claude-opus-5-6": {
		maxTokens: 128_000,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 4.0, // $4 per million input tokens
		outputPrice: 20.0, // $20 per million output tokens
		cacheWritesPrice: 5.0, // $5 per million tokens (5m cache writes)
		cacheWritesPrice1h: 8, // $8.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.2, // $0.20 per million tokens (5% of base input price)
		// Opus 5.6 always uses adaptive thinking and rejects manual budget_tokens
		// and sampling parameters. The default effort is medium.
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Opus 5.6 is Anthropic's most capable model for long-running agentic coding and knowledge work, with always-on adaptive thinking.",
	},
	"claude-haiku-5-5": {
		maxTokens: 128_000,
		contextWindow: 1_000_000, // 1M context window native (no beta header required)
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		// Standard pricing (prompts of 100,000 tokens or fewer) from Anthropic's
		// pricing page. Prompts over 100,000 tokens bill at tiered rates
		// ($0.50 in / $2.50 out / $0.625 5m cache write / $0.05 cache read per
		// million tokens) that this entry does not model.
		// https://platform.claude.com/docs/en/about-claude/pricing
		inputPrice: 0.1, // $0.10 per million input tokens
		outputPrice: 0.5, // $0.50 per million output tokens
		cacheWritesPrice: 0.125, // $0.125 per million tokens (5m cache writes)
		cacheWritesPrice1h: 0.2, // $0.20 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.01, // $0.01 per million tokens (cache hits / refreshes)
		// Haiku 5.5 uses the same adaptive-thinking / binary-toggle convention as
		// Sonnet 5 and Opus 5 on the direct Anthropic provider path. Manual
		// extended thinking (budget_tokens) is not accepted, and sampling
		// parameters (temperature/top_p/top_k) must be omitted.
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Haiku 5.5 is the fastest, most efficient Claude 5.5 model, built for high-volume, latency-sensitive coding and agent work.",
	},
	"claude-fable-5-2": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 8.0, // $8 per million input tokens
		outputPrice: 40.0, // $40 per million output tokens
		cacheWritesPrice: 10, // $10.00 per million tokens (5m cache writes)
		cacheWritesPrice1h: 16, // $16.00 per million tokens (1h cache writes)
		cacheReadsPrice: 0.2, // $0.20 per million tokens (2.5% of base input price)
		// Fable 5.2 only accepts adaptive thinking (or an omitted thinking field).
		// Manual budget_tokens and non-default sampling parameters return a 400.
		// Unlike Fable 5.1, a request that fails the thinking prefix check (the
		// system prompt, tools, or an earlier message changed since a thinking
		// block was produced) returns a 400, so the provider path sends the
		// documented drop_block stopgap for this model.
		// https://platform.claude.com/docs/en/models/fable-5-2/whats-new-fable-5-2
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Fable 5.2 is built for demanding reasoning and long-horizon agentic work, with always-on adaptive thinking.",
	},
	"claude-mythos-5-2": {
		maxTokens: 128_000,
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 8.0, // $8 per million input tokens
		outputPrice: 40.0, // $40 per million output tokens
		cacheWritesPrice: 10, // $10.00 per million tokens (5m cache writes)
		cacheWritesPrice1h: 16, // $16.00 per million tokens (1h cache writes)
		cacheReadsPrice: 0.2, // $0.20 per million tokens (2.5% of base input price)
		// Mythos 5.2 is the same model as Fable 5.2 under a gated model ID, so
		// it shares Fable 5.2's adaptive-thinking and sampling constraints:
		// only adaptive thinking (or an omitted thinking field) is accepted,
		// manual budget_tokens and non-default sampling parameters return a
		// 400, and the thinking prefix check needs the drop_block stopgap.
		// Access requires Anthropic verification-program approval.
		// https://platform.claude.com/docs/en/models/mythos-5-2/overview
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Mythos 5.2 is Claude Fable 5.2 for verified organizations, built for demanding reasoning and long-horizon agentic work, with always-on adaptive thinking. Access requires Anthropic verification-program approval.",
	},
	"claude-fable-5-1": {
		maxTokens: 128_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 10.0, // $10 per million input tokens
		outputPrice: 50.0, // $50 per million output tokens
		cacheWritesPrice: 12.5, // $12.50 per million tokens (5-minute cache)
		cacheWritesPrice1h: 20, // $20.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.25, // $0.25 per million tokens (2.5% of base input price)
		// Fable 5.1 only accepts adaptive thinking (or an omitted thinking field).
		// Manual budget_tokens and non-default sampling parameters return a 400.
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Fable 5.1 extends Fable 5 with stronger long-running agentic coding, multistep research, and document work.",
	},
	"claude-fable-5": {
		maxTokens: 128_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 1_000_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 10.0, // $10 per million input tokens
		outputPrice: 50.0, // $50 per million output tokens
		cacheWritesPrice: 12.5, // $12.50 per million tokens
		cacheWritesPrice1h: 20, // $20.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 1.0, // $1.00 per million tokens
		// Fable 5 uses the same adaptive-thinking / binary-toggle convention as
		// Opus 4.7+ on the direct Anthropic provider path.
		supportsReasoningBudget: true,
		supportsReasoningBinary: true,
		supportsTemperature: false,
		description:
			"Claude Fable 5 is Anthropic's most capable widely released model for the most demanding reasoning and long-horizon agentic work.",
	},
	"claude-opus-4-5-20251101": {
		// Deprecated on the Anthropic API on 2026-11-23; retires 2027-01-22.
		deprecated: true,
		maxTokens: 32_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 5.0, // $5 per million input tokens
		outputPrice: 25.0, // $25 per million output tokens
		cacheWritesPrice: 6.25, // $6.25 per million tokens
		cacheWritesPrice1h: 10, // $10.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.5, // $0.50 per million tokens
		supportsReasoningBudget: true,
	},
	"claude-opus-4-1-20250805": {
		// Retired from the Anthropic API on 2026-08-05.
		deprecated: true,
		maxTokens: 32_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 15.0, // $15 per million input tokens
		outputPrice: 75.0, // $75 per million output tokens
		cacheWritesPrice: 18.75, // $18.75 per million tokens
		cacheWritesPrice1h: 30, // $30.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 1.5, // $1.50 per million tokens
		supportsReasoningBudget: true,
	},
	"claude-opus-4-20250514": {
		// Retired from the Anthropic API on 2026-06-15.
		deprecated: true,
		maxTokens: 32_000, // Overridden to 8k if `enableReasoningEffort` is false.
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 15.0, // $15 per million input tokens
		outputPrice: 75.0, // $75 per million output tokens
		cacheWritesPrice: 18.75, // $18.75 per million tokens
		cacheWritesPrice1h: 30, // $30.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 1.5, // $1.50 per million tokens
		supportsReasoningBudget: true,
	},
	"claude-3-7-sonnet-20250219:thinking": {
		// Retired from the Anthropic API on 2026-02-19.
		deprecated: true,
		maxTokens: 128_000, // Unlocked by passing `beta` flag to the model. Otherwise, it's 64k.
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 3.0, // $3 per million input tokens
		outputPrice: 15.0, // $15 per million output tokens
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3, // $0.30 per million tokens
		supportsReasoningBudget: true,
		requiredReasoningBudget: true,
	},
	"claude-3-7-sonnet-20250219": {
		// Retired from the Anthropic API on 2026-02-19.
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 3.0, // $3 per million input tokens
		outputPrice: 15.0, // $15 per million output tokens
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3, // $0.30 per million tokens
	},
	"claude-3-5-sonnet-20241022": {
		// Retired from the Anthropic API on 2025-10-28.
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 3.0, // $3 per million input tokens
		outputPrice: 15.0, // $15 per million output tokens
		cacheWritesPrice: 3.75, // $3.75 per million tokens
		cacheWritesPrice1h: 6, // $6.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.3, // $0.30 per million tokens
	},
	"claude-3-5-haiku-20241022": {
		// Retired from the Anthropic API on 2026-02-19.
		deprecated: true,
		maxTokens: 8192,
		contextWindow: 200_000,
		supportsImages: false,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 1.0,
		outputPrice: 5.0,
		cacheWritesPrice: 1.25,
		cacheWritesPrice1h: 2, // $2.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.1,
	},
	"claude-3-opus-20240229": {
		// Retired from the Anthropic API on 2026-01-05.
		deprecated: true,
		maxTokens: 4096,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 15.0,
		outputPrice: 75.0,
		cacheWritesPrice: 18.75,
		cacheWritesPrice1h: 30, // $30.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 1.5,
	},
	"claude-3-haiku-20240307": {
		// Retired from the Anthropic API on 2026-04-20.
		deprecated: true,
		maxTokens: 4096,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 0.25,
		outputPrice: 1.25,
		cacheWritesPrice: 0.3,
		cacheWritesPrice1h: 0.5, // $0.50 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.03,
	},
	"claude-haiku-4-5-20251001": {
		maxTokens: 64_000,
		contextWindow: 200_000,
		supportsImages: true,
		supportsPromptCache: true,
		promptCacheTtlSupport: ["5m", "1h"],
		inputPrice: 1.0,
		outputPrice: 5.0,
		cacheWritesPrice: 1.25,
		cacheWritesPrice1h: 2, // $2.00 per million tokens (2x input price, 1h cache writes)
		cacheReadsPrice: 0.1,
		supportsReasoningBudget: true,
		description:
			"Claude Haiku 4.5 delivers near-frontier intelligence at lightning speeds with extended thinking, vision, and multilingual support.",
	},
} as const satisfies Record<string, ModelInfo>

export const ANTHROPIC_DEFAULT_MAX_TOKENS = 8192

export const anthropicProviderDefinition = createProviderDefinition({
	apiProvider: providerIdentifiers.anthropic,
	modelIdKey: API_MODEL_ID_FIELD,
	getModelId: createModelIdAccessor(API_MODEL_ID_FIELD),
	getDefaultModelId: () => anthropicDefaultModelId,
	schema: {
		...apiModelIdProviderModelShape,
		apiKey: z.string().optional(),
		anthropicBaseUrl: z.string().optional(),
		anthropicUseAuthToken: z.boolean().optional(),
		anthropicBeta1MContext: z.boolean().optional(), // Enable 'context-1m-2025-08-07' beta for 1M context window.
	},
})
