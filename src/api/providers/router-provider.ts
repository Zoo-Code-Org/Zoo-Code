import OpenAI from "openai"

import { type ModelInfo, type ModelRecord } from "@roo-code/types"

import { ApiHandlerOptions, RouterName } from "../../shared/api"

import { BaseProvider } from "./base-provider"
import { getModels, getModelsFromCache, refreshModels } from "./fetchers/modelCache"
import { detachOnAbort } from "./utils/abort-signal"
import { createRequestDeadlineFetchOptions } from "./utils/request-deadlines"

import { DEFAULT_HEADERS, NOT_PROVIDED } from "./constants"

type RouterProviderOptions = {
	name: RouterName
	baseURL: string
	fetchOptions?: { redirect: RequestRedirect }
	apiKey?: string
	modelId?: string
	defaultModelId: string
	defaultModelInfo: ModelInfo
	options: ApiHandlerOptions
}

export abstract class RouterProvider extends BaseProvider {
	protected readonly options: ApiHandlerOptions
	protected readonly name: RouterName
	protected models: ModelRecord = {}
	protected readonly modelId?: string
	protected readonly defaultModelId: string
	protected readonly defaultModelInfo: ModelInfo
	protected readonly apiKey?: string
	protected readonly client: OpenAI

	constructor({
		options,
		name,
		baseURL,
		fetchOptions,
		apiKey,
		modelId,
		defaultModelId,
		defaultModelInfo,
	}: RouterProviderOptions) {
		super()

		this.options = options
		this.name = name
		this.modelId = modelId
		this.defaultModelId = defaultModelId
		this.defaultModelInfo = defaultModelInfo
		this.apiKey = apiKey
		this.catalogApiKey = apiKey

		this.client = new OpenAI({
			baseURL,
			fetchOptions,
			apiKey: apiKey ?? NOT_PROVIDED,
			defaultHeaders: {
				...DEFAULT_HEADERS,
				...(options.openAiHeaders || {}),
			},
			timeout: this.timeoutMs,
			...createRequestDeadlineFetchOptions(this.timeoutMs, baseURL),
		})
	}

	private modelFetchPromise?: Promise<{ id: string; info: ModelInfo }>
	private catalogApiKey?: string

	protected getCatalogApiKey(): string | undefined {
		return this.apiKey
	}

	private syncCatalogApiKey(apiKey: string | undefined): void {
		if (this.catalogApiKey === apiKey) return
		this.catalogApiKey = apiKey
		this.models = {}
		this.missingModelRefreshAt = undefined
		this.modelFetchPromise = undefined
	}
	/** Last lookup for this handler’s configured model, when the catalog did not contain it. */
	private missingModelRefreshAt?: number
	private static readonly MISSING_MODEL_RETRY_MS = 5 * 60 * 1000

	public async fetchModel(): Promise<{ id: string; info: ModelInfo }> {
		const apiKey = this.getCatalogApiKey()
		this.syncCatalogApiKey(apiKey)
		// Refetch when the selected model is missing — a stale non-empty map
		// would otherwise keep serving defaultModelInfo prices for cost estimates.
		const id = this.modelId || this.defaultModelId
		if (this.models[id]) {
			return this.getModel()
		}

		// After a catalog fetch that still lacks this id, don't hammer getModels
		// on every createMessage; retry only after the negative-cache window.
		const lastMissingAttempt = this.missingModelRefreshAt
		if (
			lastMissingAttempt !== undefined &&
			Date.now() - lastMissingAttempt < RouterProvider.MISSING_MODEL_RETRY_MS
		) {
			return this.getModel()
		}

		if (!this.modelFetchPromise) {
			const fetchOptions = {
				provider: this.name,
				apiKey,
				baseUrl: this.client.baseURL,
			}

			const fetch = (async () => {
				let models = await getModels(fetchOptions, this)

				// getModels may return a shared cached catalog that predates this
				// model. Force a provider refresh before recording a miss so
				// newly listed models are not blocked for MISSING_MODEL_RETRY_MS.
				// Auth-scoped providers already bypass that cache in getModels;
				// a miss already reflects a live response, so skip a second request.
				if (!models[id] && !this.getModelCacheScope()?.authScoped) {
					models = await refreshModels(fetchOptions, this)
				}

				if (apiKey !== this.getCatalogApiKey()) return this.fetchModel()
				this.models = models

				this.missingModelRefreshAt = models[id] ? undefined : Date.now()
				return this.getModel()
			})().finally(() => {
				if (this.modelFetchPromise === fetch) this.modelFetchPromise = undefined
			})
			this.modelFetchPromise = fetch
		}

		return this.modelFetchPromise
	}

	async ensureModelFetched(signal?: AbortSignal): Promise<void> {
		// A caller that already gave up must not start (or keep) a wait on the
		// shared catalog fetch.
		if (signal?.aborted) {
			throw signal.reason
		}

		const fetch = this.fetchModel()
		if (!signal) {
			await fetch
			return
		}

		// Detach this waiter as soon as the signal aborts; the shared in-flight
		// fetch continues for any other waiter and still populates the cache.
		await detachOnAbort(fetch, signal)
	}

	override getModel(): { id: string; info: ModelInfo } {
		const apiKey = this.getCatalogApiKey()
		this.syncCatalogApiKey(apiKey)
		// Use `||` (not `??`) so an empty-string modelId also falls back to the default,
		// guaranteeing a non-empty id rather than forwarding "" to the API as an invalid
		// request. Note this guarantees non-empty, not viable: defaultModelId is provider-
		// supplied and may not be a model that actually exists on the user's server (e.g.
		// OpenAI-compatible have no inherent default), so a configured-but-empty selection
		// can still resolve to a model the server rejects.
		const id = this.modelId || this.defaultModelId

		// First check instance models (populated by fetchModel)
		if (this.models[id]) {
			return { id, info: this.models[id] }
		}

		// Fall back to global cache (synchronous disk/memory cache).
		// Pass the full options so URL-scoped providers (litellm, ollama, etc.)
		// resolve the same compound cache key that fetchModel() wrote under.
		const cachedModels = getModelsFromCache(
			{
				provider: this.name,
				baseUrl: this.client.baseURL,
				apiKey,
			},
			this,
		)
		if (cachedModels?.[id]) {
			// Also populate instance models for future calls
			this.models = cachedModels
			return { id, info: cachedModels[id] }
		}

		// Last resort: keep the configured id so we don't swap models, but zero
		// prices so we don't bill the UI with defaultModelInfo's $/token rates.
		if (id !== this.defaultModelId) {
			return {
				id,
				info: {
					...this.defaultModelInfo,
					inputPrice: 0,
					outputPrice: 0,
					cacheWritesPrice: 0,
					cacheReadsPrice: 0,
				},
			}
		}

		return { id, info: this.defaultModelInfo }
	}

	protected supportsTemperature(modelId: string): boolean {
		return !modelId.startsWith("openai/o3-mini")
	}
}
