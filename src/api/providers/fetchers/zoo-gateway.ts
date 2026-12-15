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

// Zoo sessions are issued by the configured sign-in server. A profile may
// select a path on that server but cannot redirect its credentials to another origin.
export function resolveZooGatewayBaseUrl(profileUrl?: string): string {
	const authBaseUrl = getZooCodeBaseUrl()
	if (profileUrl && URL.canParse(profileUrl) && URL.canParse(authBaseUrl)) {
		const endpoint = new URL(profileUrl)
		if (
			(endpoint.protocol === "https:" || endpoint.protocol === "http:") &&
			endpoint.origin === new URL(authBaseUrl).origin
		) {
			return endpoint.href
		}
	}
	return `${authBaseUrl}/api/gateway/v1`
}

/**
 * getZooGatewayModels
 *
 * Fetches models from the Zoo Gateway API. Requires authentication via the zoo_ext_ token.
 */

export async function getZooGatewayModels(options?: ApiHandlerOptions): Promise<Record<string, ModelInfo>> {
	const models: Record<string, ModelInfo> = {}
	const baseURL = resolveZooGatewayBaseUrl(options?.zooGatewayBaseUrl)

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
			sensitiveHeaders: ["Authorization"],
		})
		const result = vercelAiGatewayModelsResponseSchema.safeParse(response.data)

		if (!result.success) {
			console.error(`Zoo Gateway models response is invalid ${JSON.stringify(result.error.format())}`)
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
			`Error fetching Zoo Gateway models: name=${err.name ?? "Error"} code=${err.code ?? "unknown"} status=${err.response?.status ?? "unknown"} ${err.response?.statusText ?? ""} message=${err.message ?? "unknown error"}`,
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
