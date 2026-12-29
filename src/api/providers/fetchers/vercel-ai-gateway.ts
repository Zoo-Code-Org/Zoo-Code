import axios from "axios"
import { z } from "zod"

import type { ModelInfo } from "@roo-code/types"
import { VERCEL_AI_GATEWAY_VISION_ONLY_MODELS, VERCEL_AI_GATEWAY_VISION_AND_TOOLS_MODELS } from "@roo-code/types"

import type { ApiHandlerOptions } from "../../../shared/api"
import { parseApiPrice } from "../../../shared/cost"

import { throwIfAborted } from "../utils/abort-signal"

const VERCEL_ANTHROPIC_NO_TEMPERATURE_MODELS = new Set([
	"anthropic/claude-fable-5.1",
	"anthropic/claude-fable-5",
	"anthropic/claude-sonnet-5",
	"anthropic/claude-sonnet-5.5",
	"anthropic/claude-opus-5",
	"anthropic/claude-opus-5-5",
	"anthropic/claude-haiku-5.5",
])

// These models reject a request if an earlier assistant message has no `reasoning_content`.
const REASONING_HISTORY_MODELS = new Set(["reflection/beam", "reflection/beam-contributor"])

/**
 * VercelAiGatewayPricing
 */

const vercelAiGatewayPricingSchema = z.object({
	input: z.string().optional(), // Image models don't have an input price.
	output: z.string().optional(), // Embedding and image models don't have an output price.
	input_cache_write: z.string().optional(),
	input_cache_read: z.string().optional(),
	image: z.string().optional(), // Only image models have an image price.
})

/**
 * VercelAiGatewayModel
 */

const vercelAiGatewayModelSchema = z.object({
	id: z.string(),
	object: z.string(),
	// Zoo Gateway / Bedrock catalog entries omit these; they are not used for routing.
	created: z.number().optional(),
	owned_by: z.string(),
	name: z.string(),
	description: z.string().optional(),
	context_window: z.number(),
	max_tokens: z.number(),
	type: z.string(),
	tags: z.array(z.string()).optional(),
	pricing: vercelAiGatewayPricingSchema,
})

export type VercelAiGatewayModel = z.infer<typeof vercelAiGatewayModelSchema>

/**
 * VercelAiGatewayModelsResponse
 */

export const vercelAiGatewayModelsResponseSchema = z.object({
	object: z.string(),
	data: z.array(vercelAiGatewayModelSchema),
})

type VercelAiGatewayModelsResponse = z.infer<typeof vercelAiGatewayModelsResponseSchema>

/**
 * getVercelAiGatewayModels
 */

export async function getVercelAiGatewayModels(
	_options?: ApiHandlerOptions,
	opts?: { signal?: AbortSignal },
): Promise<Record<string, ModelInfo>> {
	const models: Record<string, ModelInfo> = {}
	const baseURL = "https://ai-gateway.vercel.sh/v1"

	try {
		const response = await axios.get<VercelAiGatewayModelsResponse>(`${baseURL}/models`, { signal: opts?.signal })
		const result = vercelAiGatewayModelsResponseSchema.safeParse(response.data)
		const data = result.success ? result.data.data : response.data.data

		if (!result.success) {
			console.error(`Vercel AI Gateway models response is invalid ${JSON.stringify(result.error.format())}`)
		}

		for (const model of data) {
			const { id } = model

			// Only include language models for chat inference.
			// Embedding models are statically defined in embeddingModels.ts.
			if (model.type !== "language") {
				continue
			}

			models[id] = parseVercelAiGatewayModel({ id, model })
		}
	} catch (error) {
		// Surface cancellation as a rejection: logging and returning here would
		// present an aborted fetch to callers as a successful (partial) catalog.
		throwIfAborted(opts?.signal)

		console.error(
			`Error fetching Vercel AI Gateway models: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
		)
	}

	return models
}

/**
 * parseVercelAiGatewayModel
 */

export const parseVercelAiGatewayModel = ({ id, model }: { id: string; model: VercelAiGatewayModel }): ModelInfo => {
	const cacheWritesPrice = model.pricing?.input_cache_write
		? parseApiPrice(model.pricing?.input_cache_write)
		: undefined

	const cacheReadsPrice = model.pricing?.input_cache_read ? parseApiPrice(model.pricing?.input_cache_read) : undefined

	const supportsPromptCache = typeof cacheWritesPrice !== "undefined" && typeof cacheReadsPrice !== "undefined"
	const supportsImages = Array.isArray(model.tags)
		? model.tags.includes("vision")
		: VERCEL_AI_GATEWAY_VISION_ONLY_MODELS.has(id) || VERCEL_AI_GATEWAY_VISION_AND_TOOLS_MODELS.has(id)

	const modelInfo: ModelInfo = {
		maxTokens: model.max_tokens,
		contextWindow: model.context_window,
		supportsImages,
		supportsPromptCache,
		inputPrice: parseApiPrice(model.pricing?.input),
		outputPrice: parseApiPrice(model.pricing?.output),
		cacheWritesPrice,
		cacheReadsPrice,
		description: model.description ?? model.name,
	}

	if (id === "google/gemini-4-argon") {
		// The gateway catalog reports context_window and max_tokens of 1,000,000,
		// but Google's authoritative limits are a shared 1,048,576-token window
		// (input + thinking + output) and a 65,536-token single-request output cap
		// (longer decodes use continuation tokens).
		modelInfo.contextWindow = 1_048_576
		modelInfo.maxTokens = 65_536
		modelInfo.supportsReasoningEffort = ["low", "medium", "high"]
		modelInfo.reasoningEffort = "medium"
		// The Google backend ignores temperature/top_p/top_k on this model.
		modelInfo.supportsTemperature = false
	}

	if (id === "openai/gpt-6-astra" || id === "openai/gpt-6-astra-fast") {
		modelInfo.supportsReasoningEffort = ["low", "medium", "high", "xhigh", "max"]
		modelInfo.requiredReasoningEffort = true
		modelInfo.reasoningEffort = "medium"
		modelInfo.supportsTemperature = false
	}

	if (VERCEL_ANTHROPIC_NO_TEMPERATURE_MODELS.has(id)) {
		modelInfo.supportsTemperature = false
	}

	if (REASONING_HISTORY_MODELS.has(id)) {
		modelInfo.preserveReasoning = true
	}

	return modelInfo
}
