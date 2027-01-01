import axios from "axios"
import { z } from "zod"

import type { ModelInfo } from "@roo-code/types"
import { cloudWiseDefaultModelInfo, CLOUDWISE_BASE_URL } from "@roo-code/types"

import { throwIfAborted } from "../utils/abort-signal"
import { parseApiPrice } from "../../../shared/cost"

// The CloudWise `/models` endpoint uses the same field names as OpenRouter:
// `architecture`, `pricing.prompt/completion/input_cache_read` and
// `top_provider.max_completion_tokens`. Everything except id and name is
// optional because the catalog also lists media models that omit
// `context_length` and `pricing` entirely.
const cloudWiseArchitectureSchema = z.object({
	input_modalities: z.array(z.string()).nullish(),
	output_modalities: z.array(z.string()).nullish(),
	tokenizer: z.string().nullish(),
})

const cloudWisePricingSchema = z.object({
	prompt: z.string().nullish(),
	completion: z.string().nullish(),
	input_cache_write: z.string().nullish(),
	input_cache_read: z.string().nullish(),
})

const cloudWiseModelSchema = z.object({
	id: z.string(),
	name: z.string(),
	description: z.string().nullish(),
	context_length: z.number().nullish(),
	architecture: cloudWiseArchitectureSchema.nullish(),
	pricing: cloudWisePricingSchema.nullish(),
	top_provider: z.object({ max_completion_tokens: z.number().nullish() }).nullish(),
})

export type CloudWiseModel = z.infer<typeof cloudWiseModelSchema>

const cloudWiseModelsResponseSchema = z.object({
	data: z.array(cloudWiseModelSchema),
})

/**
 * Maps a raw CloudWise model entry to the internal {@link ModelInfo} shape.
 *
 * Falls back to {@link cloudWiseDefaultModelInfo} when the payload omits the
 * context window, and derives the output budget the same way the OpenRouter
 * fetcher does when the gateway does not publish one.
 *
 * @param model - Validated model entry from the `/models` response.
 * @returns Normalised model metadata suitable for the model picker.
 */
export const parseCloudWiseModel = (model: CloudWiseModel): ModelInfo => {
	const cacheWritesPrice = parseApiPrice(model.pricing?.input_cache_write)
	const cacheReadsPrice = parseApiPrice(model.pricing?.input_cache_read)

	return {
		maxTokens:
			model.top_provider?.max_completion_tokens ??
			(model.context_length ? Math.ceil(model.context_length * 0.2) : cloudWiseDefaultModelInfo.maxTokens),
		contextWindow: model.context_length ?? cloudWiseDefaultModelInfo.contextWindow,
		supportsImages: model.architecture?.input_modalities?.includes("image") ?? false,
		supportsPromptCache: typeof cacheReadsPrice !== "undefined",
		inputPrice: parseApiPrice(model.pricing?.prompt),
		outputPrice: parseApiPrice(model.pricing?.completion),
		cacheWritesPrice,
		cacheReadsPrice,
		description: model.description || model.name,
	}
}

/**
 * Fetches the model catalog from the CloudWise `/models` endpoint.
 *
 * The catalog also advertises image and video generators, plus an `auto`
 * router with no declared context window. Both are skipped, because a coding
 * agent can only use entries it can plan a request around.
 *
 * @param opts - Optional per-request controls; `signal` cancels the in-flight request.
 * @returns A record mapping model IDs to their normalised {@link ModelInfo}.
 */
export async function getCloudWiseModels(opts?: {
	signal?: AbortSignal
	baseUrl?: string
}): Promise<Record<string, ModelInfo>> {
	const models: Record<string, ModelInfo> = {}
	const baseURL = opts?.baseUrl || CLOUDWISE_BASE_URL

	try {
		const response = await axios.get(`${baseURL}/models`, { signal: opts?.signal })

		const result = cloudWiseModelsResponseSchema.safeParse(response.data)
		const rawData = result.success ? result.data.data : response.data?.data
		const data = Array.isArray(rawData) ? rawData : []

		if (!result.success) {
			console.warn(
				`CloudWise models response did not match expected schema; falling back to per-item parsing: ${JSON.stringify(result.error.format())}`,
			)
		}

		for (const rawModel of data) {
			const parsed = cloudWiseModelSchema.safeParse(rawModel)
			if (!parsed.success) {
				console.warn(`Skipping invalid CloudWise model entry: ${JSON.stringify(rawModel)}`)
				continue
			}

			const outputModalities = parsed.data.architecture?.output_modalities ?? []
			if (outputModalities.includes("image") || outputModalities.includes("video")) {
				continue
			}

			if (!parsed.data.context_length) {
				continue
			}

			models[parsed.data.id] = parseCloudWiseModel(parsed.data)
		}
	} catch (error) {
		// Surface cancellation as a rejection: logging and returning here would
		// present an aborted fetch to callers as a successful (partial) catalog.
		throwIfAborted(opts?.signal)

		console.error(`Error fetching CloudWise models: ${error instanceof Error ? error.message : String(error)}`)
	}

	return models
}
