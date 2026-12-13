import axios from "axios"
import { z } from "zod"

import type { ModelInfo } from "@roo-code/types"
import { commandCodeDefaultModelInfo, COMMAND_CODE_BASE_URL } from "@roo-code/types"

import { throwIfAborted } from "../utils/abort-signal"

// The Command Code `/models` endpoint follows the OpenAI `/models` shape and is
// public (no key required). Only models that can answer on /chat/completions are
// kept: Claude models are served on /messages only, which this handler does not
// speak.
const commandCodeModelSchema = z.object({
	id: z.string(),
	name: z.string().optional(),
	context_length: z.number().optional(),
	supported_endpoints: z.array(z.string()).optional(),
	// Not part of the documented payload; parse these when a gateway does send them.
	modalities: z.object({ input: z.array(z.string()).optional() }).optional(),
	supports_images: z.boolean().optional(),
	supportsImages: z.boolean().optional(),
})

export type CommandCodeModel = z.infer<typeof commandCodeModelSchema>

const commandCodeModelsResponseSchema = z.object({
	data: z.array(commandCodeModelSchema),
})

const displayName = (name: string | undefined, id: string): string => (name ?? id).replace(/\s*\(latest\)\s*$/i, "")

const VISION_TOKEN = /(?:^|[-_./])(?:vl\d*|vision)(?:[-_./]|$)/

/**
 * The public catalog exposes no capability flags, so image support is inferred
 * from the model family. Errs on the side of text-only for unknown IDs so the
 * composer does not offer attachments the gateway would reject.
 */
export const inferSupportsImages = (modelId: string): boolean => {
	const id = modelId.toLowerCase()
	const leaf = id.split("/").pop() ?? id

	if (VISION_TOKEN.test(id) || id.includes("vision")) return true
	if (id.includes("gemini") || id.includes("claude")) return true
	if (id.includes("pixtral") || id.includes("llava")) return true
	if (/gemma-3(?:[-_./]|$)/.test(id)) return true
	if (/^gpt-(?:4o|4\.1|5|6)(?:[-_./]|$)/.test(leaf)) return true
	if (/^o[34](?:[-_./]|$)/.test(leaf)) return true
	if (/glm-4(?:\.\d+)?v(?:[-_./]|$)/.test(id)) return true
	if (/mistral-(?:small|medium)-3/.test(id)) return true
	if (/llama-3\.2.*vision|llama-3\.2.*[-_]vl/.test(id)) return true

	return false
}

const resolveSupportsImages = (model: CommandCodeModel): boolean => {
	const apiFlag = model.supports_images ?? model.supportsImages
	if (apiFlag !== undefined) return apiFlag

	const modalityInput = model.modalities?.input
	if (modalityInput) {
		return modalityInput.some((modality) => /image|vision/i.test(modality))
	}

	return inferSupportsImages(model.id)
}

export const parseCommandCodeModel = (model: CommandCodeModel): ModelInfo => ({
	maxTokens: commandCodeDefaultModelInfo.maxTokens,
	contextWindow: model.context_length ?? commandCodeDefaultModelInfo.contextWindow,
	supportsImages: resolveSupportsImages(model),
	supportsPromptCache: false,
	description: model.name,
	displayName: displayName(model.name, model.id),
	// The /models payload carries no capability flags, so reasoning support is
	// inferred from the model family. Values mirror the published per-model
	// effort lists; "disable" is the explicit off switch.
	supportsReasoningEffort: inferReasoningEfforts(model.id),
})

type ReasoningEffort = "disable" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

export const inferReasoningEfforts = (modelId: string): ReasoningEffort[] | undefined => {
	const id = modelId.toLowerCase()

	if (id.includes("deepseek")) return ["disable", "low", "high", "max"]
	if (id.includes("glm")) return ["disable", "low", "high", "max"]
	if (id.includes("minimax")) return ["disable", "low", "medium", "high", "xhigh", "max"]
	if (id.includes("gpt-6")) return ["disable", "low", "medium", "high", "xhigh", "max"]
	if (id.includes("gemini")) return ["disable", "low", "medium", "high", "xhigh"]
	if (id.includes("qwen")) return ["disable", "low", "high", "xhigh"]

	return undefined
}

const supportsChatCompletions = (model: CommandCodeModel): boolean =>
	!model.supported_endpoints || model.supported_endpoints.includes("/chat/completions")

export async function getCommandCodeModels(
	apiKey?: string,
	opts?: { signal?: AbortSignal },
): Promise<Record<string, ModelInfo>> {
	const models: Record<string, ModelInfo> = {}

	try {
		const response = await axios.get(`${COMMAND_CODE_BASE_URL}/models`, {
			headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
			signal: opts?.signal,
		})

		const result = commandCodeModelsResponseSchema.safeParse(response.data)
		const rawData = result.success ? result.data.data : response.data?.data
		const data = Array.isArray(rawData) ? rawData : []

		if (!result.success) {
			console.warn(
				`Command Code models response did not match expected schema; falling back to per-item parsing: ${JSON.stringify(result.error.format())}`,
			)
		}

		for (const rawModel of data) {
			const parsed = commandCodeModelSchema.safeParse(rawModel)
			if (!parsed.success) {
				console.warn(`Skipping invalid Command Code model entry: ${JSON.stringify(rawModel)}`)
				continue
			}
			if (!supportsChatCompletions(parsed.data)) {
				continue
			}
			models[parsed.data.id] = parseCommandCodeModel(parsed.data)
		}
	} catch (error) {
		throwIfAborted(opts?.signal)

		console.error(`Error fetching Command Code models: ${error instanceof Error ? error.message : String(error)}`)
	}

	return models
}
