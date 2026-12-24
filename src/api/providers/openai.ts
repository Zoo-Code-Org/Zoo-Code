import { Anthropic } from "@anthropic-ai/sdk"
import OpenAI, { AzureOpenAI } from "openai"
import axios from "axios"

import {
	type ModelInfo,
	providerIdentifiers,
	azureOpenAiDefaultApiVersion,
	isAzureAiInferenceBaseUrl,
	isAzureOpenAiBaseUrl,
	openAiModelInfoSaneDefaults,
	DEEP_SEEK_DEFAULT_TEMPERATURE,
	DEFAULT_OPEN_AI_STRICT_TOOL_SCHEMAS,
	OPENAI_AZURE_AI_INFERENCE_PATH,
	parseOpenAiExtraBody,
} from "@roo-code/types"

import type { ApiHandlerOptions } from "../../shared/api"

import { TagMatcher } from "../../utils/tag-matcher"

import { convertToOpenAiMessages } from "../transform/openai-format"
import { sanitizeSurrogates } from "../transform/sanitize-surrogates"
import { convertToR1Format } from "../transform/r1-format"
import { isOSeriesModelId } from "./utils/is-o-series-model"
import { isDatabricksEndpoint } from "./utils/databricks-endpoint"
import { buildResponsesRequest } from "./utils/openai-compatible-responses"
import { resolveOpenAiCompatibleMaxTokens } from "./utils/openai-compatible-max-tokens"
import { processResponsesApiStream, createUsageNormalizer } from "../transform/responses-api-stream"
import { ApiStream, ApiStreamUsageChunk } from "../transform/stream"
import { assertResponsesApiSuccess } from "../transform/responses-api-error"
import {
	readResponsesReasoningItem,
	responsesReasoningScope,
	type ScopedResponsesReasoningItem,
} from "../transform/responses-api-reasoning"
import { OutputTokenLimitError } from "./utils/output-token-limit-error"
import { getModelParams } from "../transform/model-params"

import { DEFAULT_HEADERS, NOT_PROVIDED } from "./constants"
import { BaseProvider } from "./base-provider"
import type { SingleCompletionHandler, ApiHandlerCreateMessageMetadata, CompletePromptOptions } from "../index"
import {
	handleOpenAIError,
	handleOpenAIRequestError,
	hasNumericHttpStatus,
	throwIfCancelled,
} from "./utils/error-handler"
import { applyThoughtSignatures, thoughtSignatureOrigin, ThoughtSignatureReader } from "./utils/thought-signature"
import { extractReasoningFromDelta } from "./utils/extract-reasoning"
import {
	bridgeExternalAbortSignal,
	createAbortError,
	isRequestAborted,
	mergeAbortSignalAndTimeout,
	throwIfAborted,
	rejectOnAbort,
	isTimeoutAbort,
} from "./utils/abort-signal"
import { RequestConfigBuilder } from "./config-builder/request-config-builder"
import { getRequestTimeoutMs } from "./utils/request-timeout"

/** Subset of OpenAI.RequestOptions built per request for the abort-signal wiring. */
type OpenAiRequestConfig = {
	path?: string
	signal?: AbortSignal
	/** Per-request SDK timeout; a positive timeoutMs overrides the client default. */
	timeout?: number
}

function isAzureV1BaseUrl(baseUrl?: string): boolean {
	try {
		return /\/openai\/v1\/?$/.test(new URL(baseUrl ?? "").pathname)
	} catch {
		return false
	}
}

type OpenAiUsage =
	| {
			prompt_tokens?: number
			completion_tokens?: number
			cache_creation_input_tokens?: number
			cache_read_input_tokens?: unknown
			prompt_tokens_details?: { cached_tokens?: unknown } | null
	  }
	| null
	| undefined

// TODO: Rename this to OpenAICompatibleHandler. Also, I think the
// `OpenAINativeHandler` can subclass from this, since it's obviously
// compatible with the OpenAI API. We can also rename it to `OpenAIHandler`.
export class OpenAiHandler extends BaseProvider implements SingleCompletionHandler {
	protected options: ApiHandlerOptions
	protected client: OpenAI
	readonly requiresThoughtSignatureDrain = true
	private readonly providerName = "OpenAI"
	private thoughtSignatureReader: ThoughtSignatureReader | undefined
	private signatureOrigin: string | undefined
	private readonly extraBody: Record<string, unknown>
	private responsesReasoning: OpenAI.Responses.ResponseReasoningItem[] = []

	constructor(options: ApiHandlerOptions) {
		super()
		this.options = options
		this.extraBody = parseOpenAiExtraBody(options.openAiExtraBody).data

		const baseURL = this.options.openAiBaseUrl || "https://api.openai.com/v1"
		const apiKey = this.options.openAiApiKey ?? NOT_PROVIDED
		const isAzureAiInference = this._isAzureAiInference(this.options.openAiBaseUrl)
		const isAzureOpenAi = isAzureOpenAiBaseUrl(this.options.openAiBaseUrl, options.openAiUseAzure)

		const headers = {
			...DEFAULT_HEADERS,
			...(this.options.openAiHeaders || {}),
		}

		const isAzureV1 = isAzureV1BaseUrl(baseURL)
		if (isAzureAiInference && this.options.openAiUseResponsesApi) {
			throw new Error(
				"Responses API requires an /openai/v1 base URL for Azure AI Inference. Update the Base URL or disable Use Responses API.",
			)
		}
		if (isAzureV1 || (isAzureOpenAi && this.options.openAiUseResponsesApi && !this.options.azureApiVersion)) {
			// Azure's v1 API supports Responses without a dated api-version parameter.
			const responsesBaseURL = isAzureV1
				? baseURL
				: `${baseURL.replace(/\/openai\/?$/i, "").replace(/\/$/, "")}/openai/v1`
			this.client = new OpenAI({
				baseURL: responsesBaseURL,
				apiKey,
				defaultHeaders: headers,
				timeout: this.timeoutMs,
			})
		} else if (isAzureAiInference) {
			// Azure AI Inference Service (e.g., for DeepSeek) uses a different path structure
			this.client = new OpenAI({
				baseURL,
				apiKey,
				defaultHeaders: headers,
				defaultQuery: { "api-version": this.options.azureApiVersion || "2024-05-01-preview" },
				timeout: this.timeoutMs,
			})
		} else if (isAzureOpenAi) {
			// Azure API shape slightly differs from the core API shape:
			// https://github.com/openai/openai-node?tab=readme-ov-file#microsoft-azure-openai
			const azureBaseURL = `${baseURL.replace(/\/openai\/?$/i, "").replace(/\/$/, "")}/openai`
			this.client = new AzureOpenAI({
				baseURL: azureBaseURL,
				apiKey,
				apiVersion: this.options.azureApiVersion || azureOpenAiDefaultApiVersion,
				defaultHeaders: headers,
				timeout: this.timeoutMs,
			})
		} else {
			this.client = new OpenAI({
				baseURL,
				apiKey,
				defaultHeaders: headers,
				timeout: this.timeoutMs,
			})
		}
	}

	override async *createMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		// Each generator owns its reader. An older usage drain cannot change the current signature.
		const signatureReader = new ThoughtSignatureReader()
		this.thoughtSignatureReader = signatureReader
		this.signatureOrigin = thoughtSignatureOrigin(
			this.options.openAiBaseUrl || "https://api.openai.com/v1",
			this.options.openAiModelId ?? "",
		)
		const modelId = this.options.openAiModelId ?? ""
		// Opt-in Responses API path: some OpenAI-compatible endpoints (e.g. Azure
		// OpenAI deployments of reasoning models behind corporate gateways) reject
		// `reasoning_effort` combined with function tools on /chat/completions and
		// require /responses instead.
		if (this.options.openAiUseResponsesApi) {
			// The Responses route hands the caller's signal to the SDK at request construction,
			// where it is bridged, so the SDK rejects it there. Throwing before the handoff would
			// skip the request entirely and drop the signal the caller passed.
			yield* this.handleResponsesApiMessage(systemPrompt, messages, metadata)
			return
		}

		const signal = metadata?.abortSignal

		// The routes below attach the caller's signal to the request they issue themselves, so a
		// signal that is already aborted fails before any of that work happens. The Responses route
		// above hands its own bridged signal to the SDK, and is guarded there rather than here.
		throwIfAborted(signal)

		const { info: modelInfo, reasoning } = this.getModel()
		const modelUrl = this.options.openAiBaseUrl ?? ""
		// Stryker disable next-line LogicalOperator: equivalent. An unset option makes `&&`
		// yield undefined, which the parameter default in convertToolsForOpenAI turns back into
		const strictToolSchemas = this.options.openAiStrictToolSchemas ?? DEFAULT_OPEN_AI_STRICT_TOOL_SCHEMAS
		const isAzureAiInference = this._isAzureAiInference(modelUrl)
		const deepseekReasoner = this.usesR1Format(modelId)
		// Databricks serving endpoints reject unsupported body fields with 400 (issue #2168):
		// never send parallel_tool_calls to one.
		const isDatabricks = isDatabricksEndpoint(this.options.openAiBaseUrl)

		if (isOSeriesModelId(modelId)) {
			yield* this.handleO3FamilyMessage(modelId, systemPrompt, messages, metadata)
			return
		}

		let systemMessage: OpenAI.Chat.ChatCompletionSystemMessageParam = {
			role: "system",
			// Sanitize lone UTF-16 surrogates: providers validating the JSON body
			// (e.g. DeepSeek) reject the whole request otherwise. See #461.
			content: sanitizeSurrogates(systemPrompt),
		}

		if (this.options.openAiStreamingEnabled ?? true) {
			let convertedMessages

			if (deepseekReasoner) {
				convertedMessages = convertToR1Format([{ role: "user", content: systemPrompt }, ...messages])
			} else {
				if (modelInfo.supportsPromptCache) {
					systemMessage = {
						role: "system",
						content: [
							{
								type: "text",
								text: sanitizeSurrogates(systemPrompt),
								// @ts-ignore-next-line
								cache_control: { type: "ephemeral" },
							},
						],
					}
				}

				convertedMessages = [systemMessage, ...convertToOpenAiMessages(messages)]

				if (modelInfo.supportsPromptCache) {
					// Note: the following logic is copied from openrouter:
					// Add cache_control to the last two user messages
					// (note: this works because we only ever add one user message at a time, but if we added multiple we'd need to mark the user message before the last assistant message)
					const lastTwoUserMessages = convertedMessages.filter((msg) => msg.role === "user").slice(-2)

					lastTwoUserMessages.forEach((msg) => {
						if (typeof msg.content === "string") {
							msg.content = [{ type: "text", text: msg.content }]
						}

						if (Array.isArray(msg.content)) {
							// NOTE: this is fine since env details will always be added at the end. but if it weren't there, and the user added a image_url type message, it would pop a text part before it and then move it after to the end.
							let lastTextPart = msg.content.filter((part) => part.type === "text").pop()

							if (!lastTextPart) {
								lastTextPart = { type: "text", text: "..." }
								msg.content.push(lastTextPart)
							}

							// @ts-ignore-next-line
							lastTextPart["cache_control"] = { type: "ephemeral" }
						}
					})
				}
			}

			const isGrokXAI = this._isGrokXAI(this.options.openAiBaseUrl)

			let requestOptions: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
				model: modelId,
				// Some OpenAI-Compatible models (e.g. claude-opus-4-7, claude-opus-4-8) reject
				// `temperature` as deprecated/unsupported, so honor the model's `supportsTemperature`
				// flag and omit it when that flag is false. Beyond that, only send `temperature` when
				// the user set a custom value or the model needs a specific default (deepseek-reasoner);
				// otherwise omit it so the server's own default applies instead of forcing 0.
				...(modelInfo.supportsTemperature !== false &&
					(this.options.modelTemperature != null || deepseekReasoner) && {
						temperature: this.options.modelTemperature ?? DEEP_SEEK_DEFAULT_TEMPERATURE,
					}),
				messages: applyThoughtSignatures(messages, convertedMessages, { origin: this.signatureOrigin }),
				stream: true as const,
				...(isGrokXAI ? {} : { stream_options: { include_usage: true } }),
				...(reasoning && reasoning),
				tools: this.convertToolsForOpenAI(metadata?.tools, strictToolSchemas),
				tool_choice: metadata?.tool_choice,
				...(isDatabricks ? {} : { parallel_tool_calls: metadata?.parallelToolCalls ?? true }),
			}

			// Add max_tokens if needed
			this.addMaxTokensIfNeeded(requestOptions, modelInfo)
			requestOptions = this.withExtraBody(requestOptions)

			// Bridged onto a request-local controller for the reason the completePrompt paths state:
			// the SDK attaches one abort listener per attempt and never removes it, so the caller's own
			// signal - which a task reuses across requests - would retain a controller for every
			// completed stream. The bridge is released with the stream loop below rather than with this
			// call, because the SDK keeps reading the response body after create() resolves, and a stop
			// must still reach that body. On a create failure there is no body to read, so the catch
			// releases it.
			const callerBridge = bridgeExternalAbortSignal(metadata?.abortSignal)
			let stream
			try {
				stream = await this.client.chat.completions.create(
					requestOptions,
					this.buildRequestConfig(
						isAzureAiInference,
						callerBridge.signal,
						getRequestTimeoutMs(metadata?.timeoutMs),
					),
				)
			} catch (error) {
				callerBridge.dispose()
				throw handleOpenAIRequestError(error, this.providerName, metadata?.abortSignal)
			}

			const matcher = new TagMatcher(
				["think", "thought"],
				(chunk) =>
					({
						type: chunk.matched ? "reasoning" : "text",
						text: chunk.data,
					}) as const,
			)

			let lastUsage
			const activeToolCallIds = new Set<string>()

			// An iterator error is normalized only after the usage record below has been handed to
			// the caller. The failure is tracked beside its value because a rejection can carry
			// `undefined`, and that rejection must still reach the handler instead of completing
			// the stream after partial output.
			let streamError: unknown = undefined
			let streamFailed = false

			try {
				for await (const chunk of stream) {
					// A frame the SDK already returned still carries its usage. Record it before the
					// abort check below, or the tokens buffered behind the last text yield are lost.
					if (chunk.usage) {
						lastUsage = chunk.usage
					}
					// Streaming-loop abort defense: the for-await above already pulled this
					// chunk; the top-of-loop break stops *processing* (and yielding) buffered
					// content that arrived after the caller's signal aborted.
					if (signal?.aborted) {
						break
					}
					const delta = chunk.choices?.[0]?.delta ?? {}
					const finishReason = chunk.choices?.[0]?.finish_reason
					signatureReader.update(delta.tool_calls)

					const reasoningText = extractReasoningFromDelta(delta)
					if (reasoningText) {
						yield { type: "reasoning", text: reasoningText }
					}

					if (delta.content) {
						for (const chunk of matcher.update(delta.content)) {
							// Same-chunk abort defense: the reasoning yield above may already have been
							// the last event the caller wanted, so the signal is re-read between the yields a
							// single chunk produces instead of only between chunks.
							if (signal?.aborted) {
								break
							}

							yield chunk
						}
					}

					yield* this.processToolCalls(delta, finishReason, activeToolCallIds, signal)
				}
			} catch (error) {
				// Normalize here, not after the usage yield: a caller that stops before the next pull
				// must still see this failure instead of an AbortError from its own later stop.
				streamError = handleOpenAIRequestError(error, this.providerName, metadata?.abortSignal)
				streamFailed = true
			} finally {
				// The stream is drained, broken, or abandoned by now, so nothing is left that can read
				// the request signal: release the caller's signal here rather than after the buffered
				// matcher content and the usage record below, which never touch the SDK.
				callerBridge.dispose()
			}

			// Usage before the verdict: a stream that recorded usage and then observed the cancellation
			// still has to hand that usage record to the caller, or the cost of the tokens it already
			// streamed disappears from the task's accounting exactly when the stream stops early.
			if (lastUsage) {
				yield this.processUsageMetrics(lastUsage, modelInfo)
			}

			if (streamFailed) {
				throw streamError
			}

			// Post-loop abort defense: a signal that aborted while the loop was running must
			// surface the Task.ts abort contract instead of letting the stream end normally
			// with the buffered matcher content below.
			throwIfCancelled(this.providerName, signal)

			// Process any remaining content. TagMatcher.pop() empties the chunk buffer on every
			// update, so final() yields at most one buffered chunk: the post-flush re-check below
			// is the flush defense - a cancellation landing at that yield must still surface the
			// abort contract instead of ending the stream normally on the next pull.
			for (const chunk of matcher.final()) {
				yield chunk
			}
			throwIfCancelled(this.providerName, signal)
		} else {
			let requestOptions: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
				model: modelId,
				messages: deepseekReasoner
					? convertToR1Format([{ role: "user", content: systemPrompt }, ...messages])
					: [systemMessage, ...convertToOpenAiMessages(messages)],
				...reasoning,
				// Tools are always present (minimum ALWAYS_AVAILABLE_TOOLS)
				tools: this.convertToolsForOpenAI(metadata?.tools, strictToolSchemas),
				tool_choice: metadata?.tool_choice,
				...(isDatabricks ? {} : { parallel_tool_calls: metadata?.parallelToolCalls ?? true }),
			}

			requestOptions.messages = applyThoughtSignatures(messages, requestOptions.messages, {
				origin: this.signatureOrigin,
			})
			// Add max_tokens if needed
			this.addMaxTokensIfNeeded(requestOptions, modelInfo)
			requestOptions = this.withExtraBody(requestOptions)

			// Request-local signal for the reason the streaming branch above states. A non-streaming
			// response is fully read by the time create() resolves, so releasing in the shared route's
			// finally covers success, failure, and a stop that lands while the response body is in
			// flight; the content yields after it are guarded by the caller's own signal, not by this one.
			const response = await this.chatWithBridge(
				requestOptions,
				metadata?.abortSignal,
				this._isAzureAiInference(modelUrl),
				getRequestTimeoutMs(metadata?.timeoutMs),
			)

			// A cancellation that lands while the response is in flight must not be reported as
			// completed work: the arrived text and tool calls are discarded and the abort contract
			// is raised instead, so Task.ts never sees content the caller already cancelled.
			throwIfCancelled(this.providerName, signal)

			const message = response.choices?.[0]?.message
			signatureReader.update(message?.tool_calls)

			if (message?.tool_calls) {
				for (const toolCall of message.tool_calls) {
					if (toolCall.type === "function") {
						// A yield suspends this generator: the caller can cancel before the next piece of content.
						throwIfCancelled(this.providerName, signal)
						yield {
							type: "tool_call",
							id: toolCall.id,
							name: toolCall.function.name,
							arguments: toolCall.function.arguments,
						}
					}
				}
			}

			// A yield suspends this generator: the caller can cancel before the next piece of content.
			throwIfCancelled(this.providerName, signal)
			yield {
				type: "text",
				text: message?.content || "",
			}

			// A cancellation after the last content chunk must not be reported as usage metrics.
			throwIfCancelled(this.providerName, signal)
			yield this.processUsageMetrics(response.usage, modelInfo)
		}
	}

	/** Sends the opt-in Responses request through the shared input and stream transforms. */
	private async *handleResponsesApiMessage(
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		this.responsesReasoning = []
		const { info: modelInfo, reasoning } = this.getModel()
		// Stryker disable next-line LogicalOperator: equivalent. An unset option makes `&&`
		// yield undefined, which the parameter default in convertToolsForOpenAI turns back into
		// the same strict value as `??`.
		const strictToolSchemas = this.options.openAiStrictToolSchemas ?? DEFAULT_OPEN_AI_STRICT_TOOL_SCHEMAS

		const reasoningItems = new Map<string, OpenAI.Responses.ResponseReasoningItem>()
		const captureReasoning = (value: unknown) => {
			const item = readResponsesReasoningItem(value)
			if (item) reasoningItems.set(item.id, item)
		}
		const body = buildResponsesRequest({
			options: this.options,
			modelInfo,
			reasoning,
			systemPrompt,
			messages,
			metadata,
			tools: this.convertToolsForOpenAI(metadata?.tools, strictToolSchemas),
			extraBody: this.extraBody,
			reasoningScope: responsesReasoningScope(this.client.baseURL),
		})

		// Bridge the external abort signal only after every throw-prone part of
		// request construction has run, so a construction failure cannot leak a
		// listener on the caller's long-lived signal.
		const { signal: abortSignal, dispose: removeExternalAbortListener } = bridgeExternalAbortSignal(
			metadata?.abortSignal,
		)

		try {
			const requestOptions = abortSignal ? { signal: abortSignal } : undefined
			if (body.stream) {
				const stream = await this.client.responses.create({ ...body, stream: true }, requestOptions)
				let completed = false
				yield* processResponsesApiStream(stream, createUsageNormalizer(), {
					onOutputItem: captureReasoning,
					onCompleted: (output) => {
						completed = true
						if (output) {
							reasoningItems.clear()
							output.forEach(captureReasoning)
						}
					},
				})
				if (!completed) throw new Error("Responses API stream ended before a completed response")
			} else {
				const response = await this.client.responses.create({ ...body, stream: false }, requestOptions)
				assertResponsesApiSuccess(response)
				for (const item of response.output) {
					captureReasoning(item)
					if (item.type === "message") {
						for (const content of item.content) {
							if (content.type === "output_text") yield { type: "text", text: content.text }
						}
					} else if (item.type === "function_call") {
						yield { type: "tool_call", id: item.call_id, name: item.name, arguments: item.arguments }
					} else if (item.type === "reasoning") {
						for (const summary of item.summary ?? []) yield { type: "reasoning", text: summary.text }
					}
				}
				const usage = createUsageNormalizer()(response.usage)
				if (usage) yield usage
			}
			this.responsesReasoning = [...reasoningItems.values()]
		} catch (error) {
			if (error instanceof OutputTokenLimitError) throw error
			if (isRequestAborted(error, abortSignal)) throw createAbortError(this.providerName)
			throw handleOpenAIError(error, this.providerName)
		} finally {
			removeExternalAbortListener()
		}
	}

	getReasoningDetails(): ScopedResponsesReasoningItem[] | undefined {
		if (!this.options.openAiUseResponsesApi || !this.responsesReasoning.length) return undefined
		const endpoint = responsesReasoningScope(this.client.baseURL)
		return structuredClone(this.responsesReasoning).map((item) => ({
			...item,
			format: "openai-responses-v1" as const,
			provider: providerIdentifiers.openai,
			endpoint,
		}))
	}

	getThoughtSignature(): string | undefined {
		return this.thoughtSignatureReader?.signature
	}

	getThoughtSignatureOrigin(): string | undefined {
		return this.signatureOrigin
	}

	protected processUsageMetrics(usage: OpenAiUsage, _modelInfo?: ModelInfo): ApiStreamUsageChunk {
		const inputTokens = usage?.prompt_tokens || 0
		const reportedCacheReadTokens = usage?.cache_read_input_tokens ?? usage?.prompt_tokens_details?.cached_tokens
		const cacheReadTokens =
			typeof reportedCacheReadTokens === "number" &&
			Number.isFinite(reportedCacheReadTokens) &&
			Number.isInteger(reportedCacheReadTokens) &&
			reportedCacheReadTokens >= 0 &&
			// Proxy-specific counters may exclude cache reads from prompt_tokens.
			// Only OpenAI's nested cached_tokens must be a subset of prompt_tokens.
			(usage?.cache_read_input_tokens != null || reportedCacheReadTokens <= inputTokens)
				? reportedCacheReadTokens || undefined
				: undefined

		return {
			type: "usage",
			inputTokens,
			outputTokens: usage?.completion_tokens || 0,
			cacheWriteTokens: usage?.cache_creation_input_tokens || undefined,
			cacheReadTokens,
		}
	}

	// Single gate for everything that depends on the R1 request format: message
	// conversion in createMessage() and reasoning retention in getModel(). Both
	// must agree, otherwise reasoning is converted for the request but stripped
	// from the follow-up context (or vice versa).
	private usesR1Format(modelId: string): boolean {
		return modelId.includes("deepseek-reasoner") || (this.options.openAiR1FormatEnabled ?? false)
	}

	override getModel() {
		const id = this.options.openAiModelId ?? ""
		const info: ModelInfo = this.options.openAiCustomModelInfo ?? openAiModelInfoSaneDefaults
		const params = getModelParams({
			format: "openai",
			modelId: id,
			model: info,
			// OpenAI Compatible edits effort in custom model info. The shared top-level
			// setting may be left over from another provider and must not override it.
			settings: { ...this.options, reasoningEffort: info.reasoningEffort },
			defaultTemperature: 0,
		})
		// Local OpenAI-compatible reasoning models (llama.cpp, LM Studio, Ollama)
		// stream reasoning_content, but Zoo Code strips it from the follow-up context
		// unless info.preserveReasoning is set. Whenever createMessage() treats the
		// model as R1 (deepseek-reasoner id or the R1 format toggle), also treat it
		// as preserving reasoning so the chain is fed back.
		return {
			id,
			info: this.usesR1Format(id) ? { ...info, preserveReasoning: true } : info,
			...params,
		}
	}

	async completePrompt(prompt: string, options?: CompletePromptOptions): Promise<string> {
		throwIfAborted(options?.abortSignal)

		try {
			if (this.options.openAiUseResponsesApi) {
				const model = this.getModel()
				const body = buildResponsesRequest({
					options: { ...this.options, openAiStreamingEnabled: false },
					modelInfo: model.info,
					reasoning: model.reasoning,
					systemPrompt: "",
					messages: [{ role: "user", content: prompt }],
					tools: undefined,
					extraBody: this.extraBody,
					reasoningScope: responsesReasoningScope(this.client.baseURL),
				})
				// The SDK clears its own fetch timer once the headers arrive and then reads the body, so the
				// deadline only stays armed if it is forwarded as this request's signal.
				// Bridged onto a request-local controller for the reason the chat branch below states: the
				// SDK keeps one abort listener per attempt, so the caller's own signal would retain a
				// controller for every completed prompt.
				const callerBridge = bridgeExternalAbortSignal(options?.abortSignal)
				const requestSignal = mergeAbortSignalAndTimeout(callerBridge.signal, options?.timeoutMs)
				let response
				try {
					const create = this.client.responses.create(
						{ ...body, stream: false },
						this.buildRequestConfig(false, requestSignal, getRequestTimeoutMs(options?.timeoutMs)),
					)
					// The SDK sleeps between retries without observing the merged signal: race the call so
					// a deadline still settles the prompt while a 429 backoff is pending (chat-path parity).
					response = requestSignal
						? await rejectOnAbort(create, requestSignal, this.providerName)
						: await create
				} catch (error) {
					// Only an abort or a deadline is normalized here. A native abort raised while the
					// Responses body is read reaches the caller as the provider's contract error, as the
					// Chat Completions branch below does; any other failure is wrapped once, by the outer catch.
					if (isRequestAborted(error, options?.abortSignal) || isTimeoutAbort(requestSignal)) {
						throw handleOpenAIRequestError(error, this.providerName, options?.abortSignal, requestSignal)
					}
					throw error
				} finally {
					callerBridge.dispose()
				}
				assertResponsesApiSuccess(response)
				// A cancellation that lands while the response is in flight must not be reported as a
				// completed prompt: the arrived answer is discarded and the abort contract is raised
				// instead, which is what the Chat Completions branch below already does. The race
				// cannot cover this window - it settles with whichever side lands first, and here the
				// response won it - so the check has to sit after the await.
				throwIfCancelled(this.providerName, options?.abortSignal, requestSignal)
				return response.output
					.flatMap((item) =>
						item.type === "message"
							? item.content
									.filter((content) => content.type === "output_text")
									.map((content) => content.text)
							: [],
					)
					.join("")
			}
			const isAzureAiInference = this._isAzureAiInference(this.options.openAiBaseUrl)
			const model = this.getModel()
			const modelInfo = model.info

			let requestOptions: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
				model: model.id,
				messages: [{ role: "user", content: prompt }],
				...model.reasoning,
			}

			// Add max_tokens if needed
			this.addMaxTokensIfNeeded(requestOptions, modelInfo)
			requestOptions = this.withExtraBody(requestOptions)

			let response
			// Bridged onto a request-local controller: the SDK attaches one abort listener per attempt
			// and does not detach it when the call settles, so handing it the caller's own signal would
			// retain a controller for every completed prompt on a signal that outlives this request. The
			// bridge is disposed in the finally below, which runs on completion, on failure and when the
			// abort race settles the call first.
			const callerBridge = bridgeExternalAbortSignal(options?.abortSignal)
			const requestSignal = mergeAbortSignalAndTimeout(callerBridge.signal, options?.timeoutMs)
			const requestConfig = this.buildRequestConfig(
				isAzureAiInference,
				requestSignal,
				getRequestTimeoutMs(options?.timeoutMs),
			)
			try {
				const create = this.client.chat.completions.create(requestOptions, requestConfig)
				// The SDK sleeps between retries and does not observe the merged signal: race the call so
				// a deadline still settles the prompt while a 429 backoff is pending.
				response = requestSignal ? await rejectOnAbort(create, requestSignal, this.providerName) : await create
			} catch (error) {
				throw handleOpenAIRequestError(error, this.providerName, options?.abortSignal, requestSignal)
			} finally {
				callerBridge.dispose()
			}

			// A cancellation that lands while the response is in flight must not be reported as a
			// completed prompt: the answer is discarded and the abort contract is raised instead.
			throwIfCancelled(this.providerName, options?.abortSignal, requestSignal)

			return response.choices?.[0]?.message.content || ""
		} catch (error) {
			if (error instanceof OutputTokenLimitError) throw error
			if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
				// The request-site handler already turned this into the contract error and chained
				// the underlying failure as its cause. Re-wrapping it here would drop that cause, so
				// name, message and cause are preserved exactly as they arrive.
				throw error
			}
			// A terminal HTTP failure keeps its own identity even when the caller stopped in the
			// same tick: the abort fallback below would mask a 401/429 as AbortError, and the
			// caller loses the top-level status Task.backoffAndAnnounce reads to pick a retry.
			if (hasNumericHttpStatus(error)) {
				throw error
			}
			// A raw SDK abort (name APIUserAbortError) or a signal that aborted mid-flight still
			// needs the contract error, with the failure that triggered it kept as the cause.
			if (isRequestAborted(error, options?.abortSignal)) {
				throw createAbortError(this.providerName, error)
			}

			if (error instanceof Error) {
				const wrapped = new Error(`${this.providerName} completion error: ${error.message}`, { cause: error })
				const source = error as Error & { status?: number; errorDetails?: unknown; code?: unknown }
				const target = wrapped as Error & { status?: number; errorDetails?: unknown; code?: unknown }
				if (source.status !== undefined) target.status = source.status
				if (source.errorDetails !== undefined) target.errorDetails = source.errorDetails
				if (source.code !== undefined) target.code = source.code
				throw wrapped
			}

			throw error
		}
	}

	/**
	 * Builds the per-request OpenAI SDK options: the Azure AI Inference path for the
	 * chat completions routes when applicable, plus the request-local signal each route
	 * issues its request on and, for completePrompt, the per-request SDK timeout. The
	 * caller's own signal is never handed over: the SDK keeps one abort listener per
	 * attempt and does not remove it when the call settles, and a task reuses one
	 * controller across requests. CompletePromptOptions is not ApiHandlerCreateMessage-
	 * Metadata (required taskId), so the merged abort/timeout signal and the timeout (a
	 * positive timeoutMs overrides the client-level default) go through setOption here
	 * too; the builder skips both when the caller supplied neither, which is how the
	 * routes end up with no per-request options at all.
	 */
	private buildRequestConfig(
		isAzureAiInference: boolean,
		requestSignal?: AbortSignal,
		requestTimeout?: number,
	): OpenAI.RequestOptions {
		return (
			new RequestConfigBuilder<OpenAiRequestConfig>()
				.setOption("path", isAzureAiInference ? OPENAI_AZURE_AI_INFERENCE_PATH : undefined)
				.setOption("signal", requestSignal)
				.setOption("timeout", requestTimeout)
				.build() ?? {}
		)
	}

	/**
	 * Issue a non-streaming chat completions request on a request-local bridge, normalize
	 * its failures against the caller's signal, and release the bridge whichever path the
	 * request took: the two non-streaming routes built exactly this wiring, so they share it.
	 * The bridge, not the caller's signal, is what the SDK receives; see buildRequestConfig.
	 * The per-request SDK timeout rides along so a caller-owned deadline keeps overriding the
	 * client default, exactly as both routes did before the bridge.
	 */
	private async chatWithBridge(
		requestOptions: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
		callerSignal: AbortSignal | undefined,
		isAzureAiInference: boolean,
		requestTimeout?: number,
	): Promise<OpenAI.Chat.Completions.ChatCompletion> {
		const callerBridge = bridgeExternalAbortSignal(callerSignal)
		try {
			const requestConfig = this.buildRequestConfig(isAzureAiInference, callerBridge.signal, requestTimeout)
			return await this.client.chat.completions.create(requestOptions, requestConfig)
		} catch (error) {
			throw handleOpenAIRequestError(error, this.providerName, callerSignal)
		} finally {
			callerBridge.dispose()
		}
	}

	private async *handleO3FamilyMessage(
		modelId: string,
		systemPrompt: string,
		messages: Anthropic.Messages.MessageParam[],
		metadata?: ApiHandlerCreateMessageMetadata,
	): ApiStream {
		const { info: modelInfo, reasoning } = this.getModel()
		const methodIsAzureAiInference = this._isAzureAiInference(this.options.openAiBaseUrl)
		// yield undefined, which the parameter default in convertToolsForOpenAI turns back into
		const strictToolSchemas = this.options.openAiStrictToolSchemas ?? DEFAULT_OPEN_AI_STRICT_TOOL_SCHEMAS
		const signal = metadata?.abortSignal
		const isDatabricks = isDatabricksEndpoint(this.options.openAiBaseUrl)

		if (this.options.openAiStreamingEnabled ?? true) {
			const isGrokXAI = this._isGrokXAI(this.options.openAiBaseUrl)

			let requestOptions: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
				model: modelId,
				messages: [
					{
						role: "developer",
						content: sanitizeSurrogates(`Formatting re-enabled\n${systemPrompt}`),
					},
					...convertToOpenAiMessages(messages),
				],
				stream: true,
				...(isGrokXAI ? {} : { stream_options: { include_usage: true } }),
				...reasoning,
				temperature: undefined,
				// Tools are always present (minimum ALWAYS_AVAILABLE_TOOLS)
				tools: this.convertToolsForOpenAI(metadata?.tools, strictToolSchemas),
				tool_choice: metadata?.tool_choice,
				...(isDatabricks ? {} : { parallel_tool_calls: metadata?.parallelToolCalls ?? true }),
			}

			// O3 family models do not support the deprecated max_tokens parameter
			// but they do support max_completion_tokens (the modern OpenAI parameter)
			// This allows O3 models to limit response length when includeMaxTokens is enabled
			this.addMaxTokensIfNeeded(requestOptions, modelInfo)
			requestOptions = this.withExtraBody(requestOptions)

			// Bridged onto a request-local controller for the reason the chat routes in
			// createMessage state. Released with the stream below, not with this call: the SDK keeps
			// reading the body after create() resolves, so a stop has to keep reaching the stream until
			// it is drained, broken, or abandoned.
			const callerBridge = bridgeExternalAbortSignal(metadata?.abortSignal)
			let stream
			try {
				stream = await this.client.chat.completions.create(
					requestOptions,
					this.buildRequestConfig(
						methodIsAzureAiInference,
						callerBridge.signal,
						getRequestTimeoutMs(metadata?.timeoutMs),
					),
				)
			} catch (error) {
				callerBridge.dispose()
				throw handleOpenAIRequestError(error, this.providerName, metadata?.abortSignal)
			}

			try {
				yield* this.handleStreamResponse(stream, signal)
			} catch (error) {
				// The creation-site catch does not cover errors raised by the async
				// iterator itself (e.g. a mid-stream abort); normalize them the same way.
				throw handleOpenAIRequestError(error, this.providerName, signal)
			} finally {
				callerBridge.dispose()
			}

			// Post-loop abort defense: a signal that aborted while the loop was running
			// must surface the Task.ts abort contract instead of letting the stream end
			// normally with the buffered content it may have pulled.
			throwIfCancelled(this.providerName, signal)
		} else {
			let requestOptions: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
				model: modelId,
				messages: [
					{
						role: "developer",
						content: sanitizeSurrogates(`Formatting re-enabled\n${systemPrompt}`),
					},
					...convertToOpenAiMessages(messages),
				],
				...reasoning,
				temperature: undefined,
				// Tools are always present (minimum ALWAYS_AVAILABLE_TOOLS)
				tools: this.convertToolsForOpenAI(metadata?.tools, strictToolSchemas),
				tool_choice: metadata?.tool_choice,
				...(isDatabricks ? {} : { parallel_tool_calls: metadata?.parallelToolCalls ?? true }),
			}

			// O3 family models do not support the deprecated max_tokens parameter
			// but they do support max_completion_tokens (the modern OpenAI parameter)
			// This allows O3 models to limit response length when includeMaxTokens is enabled
			this.addMaxTokensIfNeeded(requestOptions, modelInfo)
			requestOptions = this.withExtraBody(requestOptions)

			// Request-local signal for the reason the streaming branch above states, released in the
			// finally because a non-streaming response is fully read when create() resolves.
			const response = await this.chatWithBridge(
				requestOptions,
				metadata?.abortSignal,
				methodIsAzureAiInference,
				getRequestTimeoutMs(metadata?.timeoutMs),
			)

			// A cancellation that lands while the response is in flight must not be reported as
			// completed work: the arrived text and tool calls are discarded and the abort contract
			// is raised instead, so Task.ts never sees content the caller already cancelled.
			throwIfCancelled(this.providerName, signal)

			const message = response.choices?.[0]?.message
			if (message?.tool_calls) {
				for (const toolCall of message.tool_calls) {
					if (toolCall.type === "function") {
						// A yield suspends this generator: the caller can cancel before the next piece of content.
						throwIfCancelled(this.providerName, signal)
						yield {
							type: "tool_call",
							id: toolCall.id,
							name: toolCall.function.name,
							arguments: toolCall.function.arguments,
						}
					}
				}
			}

			// A yield suspends this generator: the caller can cancel before the next piece of content.
			throwIfCancelled(this.providerName, signal)
			yield {
				type: "text",
				text: message?.content || "",
			}
			// A cancellation after the last content chunk must not be reported as usage metrics.
			throwIfCancelled(this.providerName, signal)
			yield this.processUsageMetrics(response.usage)
		}
	}

	private async *handleStreamResponse(
		stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>,
		signal?: AbortSignal,
	): ApiStream {
		const activeToolCallIds = new Set<string>()

		for await (const chunk of stream) {
			// A usage-only frame the SDK already returned must reach the caller even when the abort
			// landed in between: the break below stops content, not the token counts.
			if (chunk.usage) {
				yield this.processUsageMetrics(chunk.usage)
			}
			// Streaming-loop abort defense: the for-await above already pulled this
			// chunk; the top-of-loop break stops *processing* (and yielding) buffered
			// content that arrived after the caller's signal aborted.
			if (signal?.aborted) {
				break
			}
			const delta = chunk.choices?.[0]?.delta
			const finishReason = chunk.choices?.[0]?.finish_reason

			if (delta) {
				if (delta.content) {
					yield {
						type: "text",
						text: delta.content,
					}
				}

				yield* this.processToolCalls(delta, finishReason, activeToolCallIds, signal)
			}
		}
	}

	/**
	 * Helper generator to process tool calls from a stream chunk.
	 * Tracks active tool call IDs and yields tool_call_partial and tool_call_end events.
	 * @param delta - The delta object from the stream chunk
	 * @param finishReason - The finish_reason from the stream chunk
	 * @param activeToolCallIds - Set to track active tool call IDs (mutated in place)
	 * @param signal - Caller abort signal, re-read before each yield so a cancelled caller stops
	 * receiving tool-call events instead of draining the ones that already arrived
	 */
	protected *processToolCalls(
		delta: OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta | undefined,
		finishReason: string | null | undefined,
		activeToolCallIds: Set<string>,
		signal?: AbortSignal,
	): Generator<
		| { type: "tool_call_partial"; index: number; id?: string; name?: string; arguments?: string }
		| { type: "tool_call_end"; id: string }
	> {
		if (delta?.tool_calls) {
			for (const toolCall of delta.tool_calls) {
				if (toolCall.id) {
					activeToolCallIds.add(toolCall.id)
				}
				// A cancelled caller must not receive tool-call partials that arrived after the
				// cancellation; the guard is read before the yield, not after it.
				if (signal?.aborted) {
					break
				}
				yield {
					type: "tool_call_partial",
					index: toolCall.index,
					id: toolCall.id,
					name: toolCall.function?.name,
					arguments: toolCall.function?.arguments,
				}
			}
		}

		// Emit tool_call_end events when finish_reason is "tool_calls"
		// This ensures tool calls are finalized even if the stream doesn't properly close
		if (finishReason === "tool_calls" && activeToolCallIds.size > 0) {
			for (const id of activeToolCallIds) {
				if (signal?.aborted) {
					break
				}
				yield { type: "tool_call_end", id }
			}
			activeToolCallIds.clear()
		}
	}

	protected _getUrlHost(baseUrl?: string): string {
		try {
			return new URL(baseUrl ?? "").hostname
		} catch {
			return ""
		}
	}

	private _isGrokXAI(baseUrl?: string): boolean {
		const urlHost = this._getUrlHost(baseUrl)
		return urlHost === "api.x.ai" || urlHost.endsWith(".x.ai")
	}

	protected _isAzureAiInference(baseUrl?: string): boolean {
		return isAzureAiInferenceBaseUrl(baseUrl) && !isAzureV1BaseUrl(baseUrl)
	}

	/**
	 * Adds max_completion_tokens to the request body if needed based on provider configuration
	 * Note: max_tokens is deprecated in favor of max_completion_tokens as per OpenAI documentation
	 * O3 family models handle max_tokens separately in handleO3FamilyMessage
	 */
	protected addMaxTokensIfNeeded(
		requestOptions:
			| OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming
			| OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
		modelInfo: ModelInfo,
	): void {
		// Only an explicit includeMaxTokens: false opts out; unset follows the checkbox default.
		// Using max_completion_tokens as max_tokens is deprecated
		const maxTokens = resolveOpenAiCompatibleMaxTokens(this.options, modelInfo)
		if (maxTokens !== undefined) {
			requestOptions.max_completion_tokens = maxTokens
		}
	}

	private withExtraBody<T extends object>(requestOptions: T): T {
		return { ...this.extraBody, ...requestOptions }
	}
}

export async function getOpenAiModels(baseUrl?: string, apiKey?: string, openAiHeaders?: Record<string, string>) {
	try {
		if (!baseUrl) {
			return []
		}

		// Trim whitespace from baseUrl to handle cases where users accidentally include spaces
		const trimmedBaseUrl = baseUrl.trim()

		if (!URL.canParse(trimmedBaseUrl)) {
			return []
		}

		const config: Record<string, any> = {}
		const headers: Record<string, string> = {
			...DEFAULT_HEADERS,
			...(openAiHeaders || {}),
		}

		if (apiKey) {
			headers["Authorization"] = `Bearer ${apiKey}`
		}

		if (Object.keys(headers).length > 0) {
			config["headers"] = headers
		}

		const response = await axios.get(`${trimmedBaseUrl}/models`, config)
		const modelsArray = response.data?.data?.map((model: any) => model.id) || []
		return [...new Set<string>(modelsArray)]
	} catch {
		return []
	}
}
