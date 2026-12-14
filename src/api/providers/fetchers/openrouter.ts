import axios from "axios"
import { z } from "zod"

import {
	type ModelInfo,
	isModelParameter,
	OPEN_ROUTER_REASONING_BUDGET_MODELS,
	OPEN_ROUTER_REQUIRED_REASONING_BUDGET_MODELS,
	anthropicModels,
} from "@roo-code/types"

import type { ApiHandlerOptions } from "../../../shared/api"
import { parseApiPrice } from "../../../shared/cost"

import { hasUsableTimeout, mergeAbortSignalAndTimeout, throwIfAborted, toSdkTimeoutMs } from "../utils/abort-signal"

import { MODEL_CATALOG_FETCH_TIMEOUT_MS } from "./modelCache"

const MAX_ENDPOINTS_BODY_BYTES = 1024 * 1024

/**
 * OpenRouterBaseModel
 */

const openRouterArchitectureSchema = z.object({
	input_modalities: z.array(z.string()).nullish(),
	output_modalities: z.array(z.string()).nullish(),
	tokenizer: z.string().nullish(),
})

const openRouterPricingSchema = z.object({
	prompt: z.string().nullish(),
	completion: z.string().nullish(),
	input_cache_write: z.string().nullish(),
	input_cache_read: z.string().nullish(),
})

const modelRouterBaseModelSchema = z.object({
	name: z.string(),
	description: z.string().optional(),
	context_length: z.number(),
	max_completion_tokens: z.number().nullish(),
	pricing: openRouterPricingSchema.optional(),
})

export type OpenRouterBaseModel = z.infer<typeof modelRouterBaseModelSchema>

export const openRouterModelSchema = modelRouterBaseModelSchema.extend({
	id: z.string(),
	architecture: openRouterArchitectureSchema.optional(),
	top_provider: z.object({ max_completion_tokens: z.number().nullish() }).optional(),
	supported_parameters: z.array(z.string()).optional(),
})

/**
 * @internal
 */

export const openRouterModelEndpointSchema = modelRouterBaseModelSchema.extend({
	provider_name: z.string(),
	tag: z.string().optional(),
})

/**
 * @internal
 */

/**
 * OpenRouterModelsResponse
 */

const openRouterModelsResponseSchema = z.object({
	data: z.array(openRouterModelSchema),
})

type OpenRouterModelsResponse = z.infer<typeof openRouterModelsResponseSchema>

/**
 * OpenRouterModelEndpointsResponse
 */

const openRouterModelEndpointsResponseSchema = z.object({
	data: z.object({
		id: z.string(),
		name: z.string(),
		description: z.string().optional(),
		architecture: openRouterArchitectureSchema.optional(),
		supported_parameters: z.array(z.string()).optional(),
		endpoints: z.array(openRouterModelEndpointSchema),
	}),
})

type OpenRouterModelEndpointsResponse = z.infer<typeof openRouterModelEndpointsResponseSchema>

/**
 * getOpenRouterModels
 */

export async function getOpenRouterModels(
	options?: ApiHandlerOptions,
	opts?: { signal?: AbortSignal },
): Promise<Record<string, ModelInfo>> {
	const models: Record<string, ModelInfo> = {}
	const baseURL = options?.openRouterBaseUrl || "https://openrouter.ai/api/v1"

	try {
		const response = await axios.get<OpenRouterModelsResponse>(`${baseURL}/models`, { signal: opts?.signal })
		const result = openRouterModelsResponseSchema.safeParse(response.data)
		const data = result.success ? result.data.data : response.data.data

		if (!result.success) {
			console.error("OpenRouter models response is invalid", result.error.format())
		}

		for (const model of data) {
			const { id, architecture, top_provider, supported_parameters = [] } = model

			// Skip image generation models (models that output images)
			if (architecture?.output_modalities?.includes("image")) {
				continue
			}

			const parsedModel = parseOpenRouterModel({
				id,
				model,
				inputModality: architecture?.input_modalities,
				outputModality: architecture?.output_modalities,
				maxTokens: top_provider?.max_completion_tokens,
				supportedParameters: supported_parameters,
			})

			models[id] = parsedModel
		}
	} catch (error) {
		// Surface cancellation as a rejection: logging and returning here would
		// present an aborted fetch to callers as a successful (partial) catalog.
		throwIfAborted(opts?.signal)

		console.error(
			`Error fetching OpenRouter models: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
		)
	}

	return models
}

/**
 * getOpenRouterModelEndpoints
 */

export async function getOpenRouterModelEndpoints(
	modelId: string,
	options?: ApiHandlerOptions,
	// untrustedBaseUrl: the base URL comes from unsaved webview settings. Reject schema-invalid
	// bodies and keep the URL out of error logs.
	opts?: { untrustedBaseUrl?: boolean; timeoutMs?: number },
): Promise<Record<string, ModelInfo>> {
	const models: Record<string, ModelInfo> = {}
	const baseURL = options?.openRouterBaseUrl || "https://openrouter.ai/api/v1"
	const untrusted = opts?.untrustedBaseUrl === true
	const timeoutMs = hasUsableTimeout(opts?.timeoutMs) ? opts.timeoutMs : MODEL_CATALOG_FETCH_TIMEOUT_MS

	try {
		// This request runs outside getModels()' single-flight, so it needs its own bound:
		// a stalled endpoint response would otherwise keep the caller's catalog load pending
		// forever, and later callers would join that pending promise instead of retrying.
		const response = await axios.get<OpenRouterModelEndpointsResponse>(`${baseURL}/models/${modelId}/endpoints`, {
			timeout: toSdkTimeoutMs(timeoutMs),
			// Also bound the whole body read, in case the transport stops its timer after the headers.
			signal: mergeAbortSignalAndTimeout(undefined, timeoutMs),
			// The base URL can come from user settings. The cap stops a huge body from filling host memory.
			maxContentLength: MAX_ENDPOINTS_BODY_BYTES,
		})
		const result = openRouterModelEndpointsResponseSchema.safeParse(response.data)
		const data = result.success ? result.data.data : response.data.data

		if (!result.success) {
			console.error("OpenRouter model endpoints response is invalid", result.error.format())
			if (untrusted) return models
		}

		const { id, architecture, endpoints } = data

		// Skip image generation models (models that output images)
		if (architecture?.output_modalities?.includes("image")) {
			return models
		}

		for (const endpoint of endpoints) {
			models[endpoint.tag ?? endpoint.provider_name] = parseOpenRouterModel({
				id,
				model: endpoint,
				inputModality: architecture?.input_modalities,
				outputModality: architecture?.output_modalities,
				maxTokens: endpoint.max_completion_tokens,
			})
		}
	} catch (error) {
		// The error text can carry a configured host name.
		console.error(
			untrusted
				? `Error fetching OpenRouter model endpoints: ${error instanceof Error ? error.name : "unknown"}`
				: `Error fetching OpenRouter model endpoints: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
		)
	}

	return models
}

/**
 * Apply the Moonshot K3 profile to an OpenRouter model record.
 *
 * OpenRouter reports `max_completion_tokens: null` for these models, so the
 * generic 0.2 context-window fallback would fabricate an inflated max_tokens
 * value (e.g. 209,716 for a 1M context window). K3 also always reasons with a
 * low/high/max effort ladder (default "high") and is fixed at temperature 1.0
 * (issue #1316 expects requests to carry an explicit `temperature: 1.0`), so
 * its wire-safe capability flags and temperature default are profiled here
 * instead of being derived from the catalogue.
 *
 * Exported so OpenRouterHandler can re-apply the profile at consumption time:
 * parsed records are persisted in the model cache, and records cached before
 * this profile existed still carry the fabricated max_tokens value and a
 * boolean supportsReasoningEffort with no default effort.
 *
 * The model ids and profile values live in the function body on purpose:
 * module-scope literals become "static" mutants, and the Stryker/Vitest
 * runner combination used by the mutation-diff gate never activates them,
 * so they would report as surviving mutants (see .github/workflows/mutation-testing.yml).
 *
 * `~moonshotai/kimi-latest` is OpenRouter's rolling Kimi alias: the catalogue
 * identifier keeps its `~` prefix, and that exact string is what reaches this
 * function as `modelId`. Issue #1316 covers the alias in addition to the exact
 * `moonshotai/kimi-k3` id.
 */
export const applyOpenRouterMoonshotK3Profile = (modelId: string, modelInfo: ModelInfo): ModelInfo => {
	// Direct comparisons instead of a Set: this runs for every model record during parsing and
	// again at consumption time, so the common non-K3 case must not pay a per-call allocation.
	// Same shape as the gpt-6-astra guard in parseOpenRouterModel.
	if (modelId !== "moonshotai/kimi-k3" && modelId !== "~moonshotai/kimi-latest") {
		return modelInfo
	}
	const moonshotK3Profile: Partial<ModelInfo> = {
		maxTokens: 32_768,
		supportsReasoningEffort: ["low", "high", "max"],
		reasoningEffort: "high",
		supportsTemperature: true,
		defaultTemperature: 1.0, // K3 is fixed at 1.0 upstream; send it explicitly (issue #1316)
	}
	return { ...modelInfo, ...moonshotK3Profile }
}

/**
 * Apply the Laguna S 2.1 preservation profile to an OpenRouter model record.
 *
 * Laguna S 2.1 interleaves thinking between tool calls.
 * It works best with preserved thinking.
 * Keep reasoning_content from prior assistant messages in the history (#1107).
 * The generic OpenRouter path stores prior reasoning as reasoning_details.
 * This profile sets preserveReasoning so Task keeps the plain text channel.
 *
 * Exported so OpenRouterHandler can re-apply the profile at consumption time.
 * Parsed records persist in the model cache.
 * Records cached before this profile existed carry no flag.
 * The re-apply sets the flag without a refetch.
 */
export const applyOpenRouterLagunaProfile = (modelId: string, modelInfo: ModelInfo): ModelInfo => {
	if (modelId !== "poolside/laguna-s-2.1") {
		return modelInfo
	}
	return { ...modelInfo, preserveReasoning: true }
}

/**
 * parseOpenRouterModel
 */

export const parseOpenRouterModel = ({
	id,
	model,
	inputModality,
	maxTokens,
	supportedParameters,
}: {
	id: string
	model: OpenRouterBaseModel
	inputModality: string[] | null | undefined
	outputModality: string[] | null | undefined
	maxTokens: number | null | undefined
	supportedParameters?: string[]
}): ModelInfo => {
	const cacheWritesPrice = model.pricing?.input_cache_write
		? parseApiPrice(model.pricing?.input_cache_write)
		: undefined

	const cacheReadsPrice = model.pricing?.input_cache_read ? parseApiPrice(model.pricing?.input_cache_read) : undefined

	const supportsPromptCache = typeof cacheReadsPrice !== "undefined" // some models support caching but don't charge a cacheWritesPrice, e.g. GPT-5

	const modelInfo: ModelInfo = {
		maxTokens: maxTokens || Math.ceil(model.context_length * 0.2),
		contextWindow: model.context_length,
		supportsImages: inputModality?.includes("image") ?? false,
		supportsPromptCache,
		inputPrice: parseApiPrice(model.pricing?.prompt),
		outputPrice: parseApiPrice(model.pricing?.completion),
		cacheWritesPrice,
		cacheReadsPrice,
		description: model.description,
		supportsReasoningEffort: supportedParameters ? supportedParameters.includes("reasoning") : undefined,
		supportedParameters: supportedParameters ? supportedParameters.filter(isModelParameter) : undefined,
	}

	if (id === "openai/gpt-6-astra" || id === "openai/gpt-6-astra-pro") {
		modelInfo.supportsReasoningEffort = ["low", "medium", "high", "xhigh", "max"]
		modelInfo.requiredReasoningEffort = true
		modelInfo.reasoningEffort = "medium"
		modelInfo.supportsTemperature = false
	}

	if (OPEN_ROUTER_REASONING_BUDGET_MODELS.has(id)) {
		modelInfo.supportsReasoningBudget = true
	}

	if (OPEN_ROUTER_REQUIRED_REASONING_BUDGET_MODELS.has(id)) {
		modelInfo.requiredReasoningBudget = true
	}

	// For backwards compatibility with the old model definitions we will
	// continue to disable extending thinking for anthropic/claude-3.7-sonnet
	// and force it for anthropic/claude-3.7-sonnet:thinking.

	if (id === "anthropic/claude-3.7-sonnet") {
		modelInfo.maxTokens = anthropicModels["claude-3-7-sonnet-20250219"].maxTokens
		modelInfo.supportsReasoningBudget = false
		modelInfo.supportsReasoningEffort = false
	}

	if (id === "anthropic/claude-3.7-sonnet:thinking") {
		modelInfo.maxTokens = anthropicModels["claude-3-7-sonnet-20250219:thinking"].maxTokens
	}

	// Set claude-sonnet-4.6 model to use the correct configuration
	if (id === "anthropic/claude-sonnet-4.6") {
		modelInfo.maxTokens = anthropicModels["claude-sonnet-4-6"].maxTokens
	}

	// Set claude-opus-4.1 model to use the correct configuration
	if (id === "anthropic/claude-opus-4.1") {
		modelInfo.maxTokens = anthropicModels["claude-opus-4-1-20250805"].maxTokens
	}

	// Set claude-opus-4.5 model to use the correct configuration
	if (id === "anthropic/claude-opus-4.5") {
		modelInfo.maxTokens = anthropicModels["claude-opus-4-5-20251101"].maxTokens
	}

	// Set claude-opus-4.6 model to use the correct configuration
	if (id === "anthropic/claude-opus-4.6") {
		modelInfo.maxTokens = anthropicModels["claude-opus-4-6"].maxTokens
	}

	// Set claude-fable-5.1 model to use the correct Anthropic configuration.
	// OpenRouter uses a dotted version suffix, unlike Anthropic's direct API.
	if (id === "anthropic/claude-fable-5.1") {
		modelInfo.maxTokens = anthropicModels["claude-fable-5-1"].maxTokens
		modelInfo.supportsReasoningBudget = true
		modelInfo.supportsReasoningBinary = true
		modelInfo.supportsTemperature = false
	}

	// Set claude-fable-5 model to use the correct Anthropic configuration
	if (id === "anthropic/claude-fable-5") {
		modelInfo.maxTokens = anthropicModels["claude-fable-5"].maxTokens
		modelInfo.supportsReasoningBinary = true
		modelInfo.supportsTemperature = false
	}

	// Set claude-sonnet-5 model to use the correct Anthropic configuration
	if (id === "anthropic/claude-sonnet-5") {
		modelInfo.maxTokens = anthropicModels["claude-sonnet-5"].maxTokens
		modelInfo.supportsReasoningBinary = true
		modelInfo.supportsTemperature = false
	}

	if (id === "anthropic/claude-sonnet-5.5") {
		modelInfo.maxTokens = anthropicModels["claude-sonnet-5-5"].maxTokens
		modelInfo.supportsReasoningBinary = true
		modelInfo.supportsTemperature = false
	}

	// Set claude-opus-5 model to use the correct Anthropic configuration
	if (id === "anthropic/claude-opus-5") {
		modelInfo.maxTokens = anthropicModels["claude-opus-5"].maxTokens
		modelInfo.supportsReasoningBinary = true
		modelInfo.supportsTemperature = false
	}

	// Set claude-opus-5-5 model to use the correct Anthropic configuration
	if (id === "anthropic/claude-opus-5-5") {
		modelInfo.maxTokens = anthropicModels["claude-opus-5-5"].maxTokens
		modelInfo.supportsReasoningBinary = true
		modelInfo.supportsTemperature = false
	}

	// Set claude-haiku-5-5 model to use the correct Anthropic configuration
	if (id === "anthropic/claude-haiku-5.5") {
		modelInfo.maxTokens = anthropicModels["claude-haiku-5-5"].maxTokens
		modelInfo.supportsReasoningBinary = true
		modelInfo.supportsTemperature = false
	}

	// Ensure correct reasoning handling for Claude Haiku 4.5 on OpenRouter
	// Use budget control and disable effort-based reasoning fallback
	if (id === "anthropic/claude-haiku-4.5") {
		modelInfo.supportsReasoningBudget = true
		modelInfo.supportsReasoningEffort = false
	}

	// Set horizon-alpha model to 32k max tokens
	if (id === "openrouter/horizon-alpha") {
		modelInfo.maxTokens = 32768
	}

	// Set horizon-beta model to 32k max tokens
	if (id === "openrouter/horizon-beta") {
		modelInfo.maxTokens = 32768
	}

	// Profile Moonshot K3 ids so fetched (and later cached) records carry the
	// correct max tokens, reasoning effort ladder, and temperature handling.
	return applyOpenRouterLagunaProfile(id, applyOpenRouterMoonshotK3Profile(id, modelInfo))
}
