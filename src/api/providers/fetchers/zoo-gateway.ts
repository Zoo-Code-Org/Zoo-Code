import axios from "axios"

import type { ModelInfo } from "@roo-code/types"

import type { ApiHandlerOptions } from "../../../shared/api"
import { getZooCodeBaseUrl, resolveZooGatewaySessionToken } from "../../../services/zoo-code-auth"

import {
	type VercelAiGatewayModel,
	parseVercelAiGatewayModel,
	vercelAiGatewayModelsResponseSchema,
} from "./vercel-ai-gateway"

// Bound model discovery so a network stall can't hang provider initialization paths.
const MODEL_DISCOVERY_TIMEOUT_MS = 15_000

// Profiles may be imported, but Zoo session tokens belong to the configured auth backend.
export function getTrustedZooGatewayBaseUrl(profileBaseUrl?: string, apiPath = "/api/gateway/v1"): string | undefined {
	const baseUrl = `${getZooCodeBaseUrl().replace(/\/+$/, "")}${apiPath}`
	if (profileBaseUrl === undefined) return baseUrl
	try {
		const profile = new URL(profileBaseUrl)
		const trusted = new URL(baseUrl)
		if (profile.username || profile.password || profile.search || profile.hash) return undefined
		const legacy = new URL(`${getZooCodeBaseUrl()}${apiPath}`)
		const matchesConfiguredPath =
			profile.pathname.replace(/\/$/, "") === trusted.pathname || profile.pathname === legacy.pathname
		return profile.origin === trusted.origin && matchesConfiguredPath ? baseUrl : undefined
	} catch {
		return undefined
	}
}

export function getConfiguredZooGatewayBaseUrl(): string {
	return `${getZooCodeBaseUrl().replace(/\/+$/, "")}/api/gateway/v1`
}

/**
 * getZooGatewayModels
 *
 * Fetches models from the Zoo Gateway API. Requires authentication via the zoo_ext_ token.
 */

export async function getZooGatewayModels(
	options?: ApiHandlerOptions,
	serviceName = "Zoo Gateway",
	apiPath = "/api/gateway/v1",
): Promise<Record<string, ModelInfo>> {
	const models: Record<string, ModelInfo> = {}
	const baseURL = getTrustedZooGatewayBaseUrl(options?.zooGatewayBaseUrl, apiPath)
	if (!baseURL) {
		return models
	}

	const sessionToken = resolveZooGatewaySessionToken(options?.zooSessionToken)
	if (!sessionToken) {
		return models
	}

	const headers: Record<string, string> = {
		Authorization: `Bearer ${sessionToken}`,
	}

	try {
		const response = await axios.get(`${baseURL}/models`, {
			headers,
			timeout: MODEL_DISCOVERY_TIMEOUT_MS,
			maxRedirects: 0,
		})
		const result = vercelAiGatewayModelsResponseSchema.safeParse(response.data)

		if (!result.success) {
			console.error(`${serviceName} models response is invalid ${JSON.stringify(result.error.format())}`)
			return models
		}

		for (const model of result.data.data) {
			const { id } = model

			// Only include language models for chat inference.
			// Embedding models are statically defined in embeddingModels.ts.
			if (model.type !== "language") {
				continue
			}

			models[id] = parseZooGatewayModel({ id, model })
		}
	} catch (error) {
		// Log only safe fields; never serialize the full error object because it
		// includes request config/headers which carry the bearer session token.
		const err = error as {
			message?: string
			name?: string
			code?: string
			response?: { status?: number; statusText?: string }
		}
		console.error(
			`Error fetching ${serviceName} models: name=${err.name ?? "Error"} code=${err.code ?? "unknown"} status=${err.response?.status ?? "unknown"} ${err.response?.statusText ?? ""} message=${err.message ?? "unknown error"}`,
		)
	}

	return models
}

/**
 * parseZooGatewayModel
 *
 * Parses a Zoo Gateway model into ModelInfo format.
 * Zoo Gateway returns the same format as Vercel AI Gateway, so we can reuse the parsing logic.
 */

export const parseZooGatewayModel = ({ id, model }: { id: string; model: VercelAiGatewayModel }): ModelInfo => {
	return parseVercelAiGatewayModel({ id, model })
}
