import axios from "axios"
import { LLM, LLMInfo, LLMInstanceInfo, LMStudioClient } from "@lmstudio/sdk"

import { type ModelInfo, lMStudioDefaultModelInfo, providerIdentifiers } from "@roo-code/types"

import { throwIfAborted } from "../utils/abort-signal"
import { getLoggableOrigin } from "../utils/endpoint-origin"

import type { ApiHandler } from "../../index"

import { flushModels } from "./modelCache"

const modelsWithLoadedDetails = new Set<string>()

export const hasLoadedFullDetails = (modelId: string): boolean => modelsWithLoadedDetails.has(modelId)

export const forceFullModelDetailsLoad = async (
	baseUrl: string,
	modelId: string,
	handler: ApiHandler,
): Promise<void> => {
	try {
		// Test the connection to LM Studio first
		// Crrors will be caught further down.
		await axios.get(`${baseUrl}/v1/models`)
		const lmsUrl = baseUrl.replace(/^http:\/\//, "ws://").replace(/^https:\/\//, "wss://")

		const client = new LMStudioClient({ baseUrl: lmsUrl })
		await client.llm.model(modelId)
		// Flush and refresh cache to get updated model details
		await flushModels({ provider: providerIdentifiers.lmstudio, baseUrl }, handler, true)

		// Mark this model as having full details loaded.
		modelsWithLoadedDetails.add(modelId)
	} catch (error) {
		if (error.code === "ECONNREFUSED") {
			console.warn(`Error connecting to LMStudio at ${getLoggableOrigin(baseUrl)}`)
		} else {
			console.error(
				`Error refreshing LMStudio model details: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
			)
		}
	}
}

export const parseLMStudioModel = (rawModel: LLMInstanceInfo | LLMInfo): ModelInfo => {
	// Handle both LLMInstanceInfo (from loaded models) and LLMInfo (from downloaded models)
	const contextLength = "contextLength" in rawModel ? rawModel.contextLength : rawModel.maxContextLength

	const modelInfo: ModelInfo = Object.assign({}, lMStudioDefaultModelInfo, {
		description: `${rawModel.displayName} - ${rawModel.path}`,
		contextWindow: contextLength,
		supportsPromptCache: true,
		supportsImages: rawModel.vision,
		maxTokens: contextLength,
	})

	return modelInfo
}

export const parseLMStudioRestModels = (probe: { data?: unknown }): Record<string, ModelInfo> => {
	const restModels: Record<string, ModelInfo> = {}
	const entries = (probe.data as { data?: unknown } | undefined)?.data
	if (!Array.isArray(entries)) {
		return restModels
	}
	for (const entry of entries as Array<{ id?: unknown }>) {
		const id = entry?.id
		if (typeof id === "string" && id !== "") {
			restModels[id] = Object.assign({}, lMStudioDefaultModelInfo, {
				description: id,
				// A REST listing carries no vision metadata: image support
				// must not be assumed for an id-only entry.
				supportsImages: false,
			})
		}
	}
	return restModels
}

export async function getLMStudioModels(
	baseUrl = "http://localhost:1234",
	opts?: { signal?: AbortSignal },
): Promise<Record<string, ModelInfo>> {
	// clear the set of models that have full details loaded
	modelsWithLoadedDetails.clear()
	// clearing the input can leave an empty string; use the default in that case
	baseUrl = baseUrl === "" ? "http://localhost:1234" : baseUrl

	const models: Record<string, ModelInfo> = {}
	// ws is required to connect using the LMStudio library
	const lmsUrl = baseUrl.replace(/^http:\/\//, "ws://").replace(/^https:\/\//, "wss://")

	try {
		if (!URL.canParse(lmsUrl)) {
			return models
		}

		// test the connection to LM Studio first
		// errors will be caught further down
		// The answer also seeds the OpenAI-compatible fallback catalog for a
		// server whose SDK channel yields nothing.
		const probe = await axios.get(`${baseUrl}/v1/models`, { signal: opts?.signal })
		const restCatalog = parseLMStudioRestModels(probe)

		// The SDK's model-list calls expose no cancellation option, so an abort
		// during them cannot reach the network; releasing the shared cache entry
		// and stopping the waiters happens at the model-cache layer.
		const client = new LMStudioClient({ baseUrl: lmsUrl })

		// First, try to get all downloaded models
		try {
			const downloadedModels = await client.system.listDownloadedModels("llm")
			for (const model of downloadedModels) {
				// Use the model path as the key since that's what users select
				models[model.path] = parseLMStudioModel(model)
			}
		} catch {
			console.warn("Failed to list downloaded models, falling back to loaded models only")
		}

		// Get loaded models for their runtime info (context size). A failure
		// here keeps the downloaded catalog instead of losing it.
		try {
			const loadedModels = (await client.llm.listLoaded().then((models: LLM[]) => {
				return Promise.all(models.map((m) => m.getModelInfo()))
			})) as Array<LLMInstanceInfo>

			// Deduplicate: For each loaded model, check if any downloaded model path contains the loaded model's key
			// This handles cases like loaded "llama-3.1" matching downloaded "Meta/Llama-3.1/Something"
			// If found, remove the downloaded version and add the loaded model (prefer loaded over downloaded for accurate runtime info)
			for (const lmstudioModel of loadedModels) {
				const loadedModelId = lmstudioModel.modelKey.toLowerCase()

				// Find if any downloaded model path contains the loaded model's key as a path segment
				// Use word boundaries or path separators to avoid false matches like "llama" matching "codellama"
				const existingKey = Object.keys(models).find((key) => {
					const keyLower = key.toLowerCase()
					// Check if the loaded model ID appears as a distinct segment in the path
					// This matches "llama-3.1" in "Meta/Llama-3.1/Something" but not "llama" in "codellama"
					return (
						keyLower.includes(`/${loadedModelId}/`) ||
						keyLower.includes(`/${loadedModelId}`) ||
						keyLower.startsWith(`${loadedModelId}/`) ||
						keyLower === loadedModelId
					)
				})

				if (existingKey) {
					// Remove the downloaded version
					delete models[existingKey]
				}

				// Add the loaded model (either as replacement or new entry)
				models[lmstudioModel.modelKey] = parseLMStudioModel(lmstudioModel)
				modelsWithLoadedDetails.add(lmstudioModel.modelKey)
			}
		} catch {
			console.warn("Failed to list loaded models, keeping the downloaded models")
		}

		// Fall back to the OpenAI-compatible catalog when the SDK channel
		// yields nothing. Chat talks to the same endpoint, so those ids are
		// usable selections.
		if (Object.keys(models).length === 0 && Object.keys(restCatalog).length > 0) {
			Object.assign(models, restCatalog)
		}
	} catch (error) {
		// An aborted connection probe must reject instead of falling through to
		// the empty-catalog handling below.
		throwIfAborted(opts?.signal)

		if (error.code === "ECONNREFUSED") {
			console.warn(`Error connecting to LMStudio at ${getLoggableOrigin(baseUrl)}`)
		} else {
			console.error(
				`Error fetching LMStudio models: ${JSON.stringify(error, Object.getOwnPropertyNames(error), 2)}`,
			)
		}
	}

	return models
}
