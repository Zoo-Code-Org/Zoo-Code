import { Anthropic } from "@anthropic-ai/sdk"

import { DEFAULT_OPEN_AI_STRICT_TOOL_SCHEMAS, type ModelInfo } from "@roo-code/types"

import type { ApiHandler, ApiHandlerCreateMessageMetadata, ModelCacheScope } from "../index"
import { ApiStream } from "../transform/stream"
import { sanitizeSurrogates, sanitizeSurrogatesDeep } from "../transform/sanitize-surrogates"
import { stripUnsupportedStrictKeywords } from "../transform/strict-tool-schema"
import { countTokens } from "../../utils/countTokens"
import { isMcpTool } from "../../utils/mcp-name"
import { detachOnAbort } from "./utils/abort-signal"
import { getApiRequestTimeout } from "./utils/timeout-config"

/**
 * Base class for API providers that implements common functionality.
 */
export abstract class BaseProvider implements ApiHandler {
	protected readonly timeoutMs: number = getApiRequestTimeout()

	private catalogFetch?: Promise<void>
	private catalogLoaded = false

	abstract createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream

	abstract getModel(): { id: string; info: ModelInfo }

	/**
	 * Converts an array of tools to be compatible with OpenAI's strict mode.
	 * Filters for function tools, applies schema conversion to their parameters,
	 * and gives every tool the same strict presence for the route: the key is
	 * either sent on every tool or omitted from every tool.
	 *
	 * Pass strict=false to serve endpoints that reject strict: true (e.g.
	 * strict-unaware OpenAI-compatible proxies): the strict key is sent on
	 * every tool with a false value (MCP tools always; non-MCP tools
	 * whenever strict is false), and declared schemas are preserved as-is.
	 *
	 * Pass strict=null for strict-unaware routes whose backends have no strict
	 * field in their tool schema at all (e.g. LiteLLM forwarding to Bedrock,
	 * which rejects the key outright with "tools.0.custom.strict: Extra inputs
	 * are not permitted", #1137): the strict key is then omitted entirely —
	 * emitted, MCP-disabled, or inherited from the caller — and declared
	 * schemas are preserved as-is. Unlike strict=false, which sends the key,
	 * strict=null removes the key.
	 */
	protected convertToolsForOpenAI(
		tools: any[] | undefined,
		strict: boolean | null = DEFAULT_OPEN_AI_STRICT_TOOL_SCHEMAS,
	): any[] | undefined {
		if (!tools) {
			return undefined
		}

		return tools.map((tool) => {
			if (tool.type !== "function") {
				return tool
			}

			// MCP tools use the 'mcp--' prefix - disable strict mode for them
			// to preserve optional parameters from the MCP server schema
			const isMcp = isMcpTool(tool.function.name)

			// Strict mode also rewrites the schema (all properties become
			// required). When disabled or unaware, the declared schema is
			// preserved as-is, retaining every original required constraint
			// (e.g. nanogpt).
			const strictAware = strict !== null
			const useStrict = strictAware && !isMcp && strict === true

			// The helper owns the strict field: one inherited from the caller is
			// dropped and re-emitted only on strict-aware routes, so a
			// strict-unaware payload can never carry the key a backend rejects.
			const { strict: _inheritedStrict, ...declaredFunction } = tool.function

			return {
				...tool,
				function: {
					...declaredFunction,
					// Sanitize lone UTF-16 surrogates: providers validating the JSON body
					// (e.g. DeepSeek) reject the whole request otherwise. See #461.
					name: sanitizeSurrogates(tool.function.name),
					description: sanitizeSurrogates(tool.function.description),
					...(strictAware ? { strict: useStrict } : {}),
					parameters: sanitizeSurrogatesDeep(
						useStrict
							? stripUnsupportedStrictKeywords(this.convertToolSchemaForOpenAI(tool.function.parameters))
							: tool.function.parameters,
					),
				},
			}
		})
	}

	/**
	 * Converts tool schemas to be compatible with OpenAI's strict mode by:
	 * - Ensuring all properties are in the required array (strict mode requirement)
	 * - Converting nullable types (["type", "null"]) to non-nullable ("type")
	 * - Adding additionalProperties: false to all object schemas (required by OpenAI Responses API)
	 * - Recursively processing nested objects and arrays
	 *
	 * This matches the behavior of ensureAllRequired in openai-native.ts
	 */
	protected convertToolSchemaForOpenAI(schema: any): any {
		if (!schema || typeof schema !== "object" || schema.type !== "object") {
			return schema
		}

		const result = { ...schema }

		// OpenAI Responses API requires additionalProperties: false on all object schemas
		// Only add if not already set to false (to avoid unnecessary mutations)
		if (result.additionalProperties !== false) {
			result.additionalProperties = false
		}

		if (result.properties) {
			const allKeys = Object.keys(result.properties)
			// OpenAI strict mode requires ALL properties to be in required array
			result.required = allKeys

			// Recursively process nested objects and convert nullable types
			const newProps = { ...result.properties }
			for (const key of allKeys) {
				const prop = newProps[key]

				// Clone each property before normalizing so strict conversion never
				// mutates caller-owned tool metadata: a later request with strict
				// disabled must still send the declared (nullable) schema.
				if (prop && typeof prop === "object" && !Array.isArray(prop)) {
					const normalizedProp = { ...prop }

					// Handle nullable types by removing null
					if (Array.isArray(normalizedProp.type) && normalizedProp.type.includes("null")) {
						const nonNullTypes = normalizedProp.type.filter((t: string) => t !== "null")
						normalizedProp.type = nonNullTypes.length === 1 ? nonNullTypes[0] : nonNullTypes
					}

					// Recursively process nested objects
					if (normalizedProp.type === "object") {
						newProps[key] = this.convertToolSchemaForOpenAI(normalizedProp)
					} else if (normalizedProp.type === "array" && normalizedProp.items?.type === "object") {
						newProps[key] = {
							...normalizedProp,
							items: this.convertToolSchemaForOpenAI(normalizedProp.items),
						}
					} else {
						newProps[key] = normalizedProp
					}
				}
			}
			result.properties = newProps
		}

		return result
	}

	/**
	 * Default token counting implementation using tiktoken.
	 * Providers can override this to use their native token counting endpoints.
	 *
	 * @param content The content to count tokens for
	 * @returns A promise resolving to the token count
	 */
	async countTokens(content: Anthropic.Messages.ContentBlockParam[]): Promise<number> {
		if (content.length === 0) {
			return 0
		}

		return countTokens(content, { useWorker: true })
	}

	/**
	 * Default: no special cache scoping. Catalog providers override this.
	 */
	getModelCacheScope(): ModelCacheScope {
		return { urlScoped: false, keyScoped: false, authScoped: false }
	}

	/**
	 * Single-flight the one-time catalog load behind ensureModelFetched().
	 *
	 * Semantics mirror RouterProvider.ensureModelFetched():
	 * - concurrent callers share one fetch;
	 * - a load that produced models is never repeated (catalogLoaded);
	 * - a failed load is retried by the next caller (the promise is cleared);
	 * - a load that resolved with an empty catalog is retried too: getModels()
	 *   deliberately does not cache an empty response, so memoizing it here would
	 *   permanently pin the handler to the fallback model info;
	 * - a caller's signal detaches only that caller's wait, never the shared fetch,
	 *   because the fetch is already bounded by modelCache's 15 s single-flight.
	 *
	 * A loader returns `false` when the catalog it assigned is empty. Returning
	 * `void` (or `true`) means the load counts as successful.
	 */
	protected async ensureCatalogLoaded(load: () => Promise<boolean | void>, signal?: AbortSignal): Promise<void> {
		if (this.catalogLoaded) return
		if (signal?.aborted) throw signal.reason

		this.catalogFetch ??= load()
			.then((hasCatalog) => {
				this.catalogLoaded = hasCatalog !== false
			})
			.finally(() => {
				this.catalogFetch = undefined
			})

		const fetch = this.catalogFetch

		if (!signal) {
			await fetch
			return
		}

		// Detach this waiter as soon as the signal aborts; the shared in-flight
		// fetch continues for any other waiter and still populates the cache.
		await detachOnAbort(fetch, signal)
	}
}
