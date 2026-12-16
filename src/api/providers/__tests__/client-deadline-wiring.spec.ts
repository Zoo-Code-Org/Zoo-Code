// npx vitest run api/providers/__tests__/client-deadline-wiring.spec.ts

// Every OpenAI-compatible client construction site must receive the
// bundled undici fetch and the deadline dispatcher, so the transport
// idle deadlines follow apiRequestTimeout (issue #1407). The budget is
// a non-default value (123000), so a hard-coded 600000 or 300000 budget
// cannot pass. PR 2690 review round 2026-12-16: exact dispatcher and
// fetch identity, it.each rows, and a base-provider proxy case.

import type { ModelInfo } from "@roo-code/types"

import { OpenAiHandler } from "../openai"
import { BaseOpenAiCompatibleProvider } from "../base-openai-compatible-provider"
import { LmStudioHandler } from "../lm-studio"
import { OpenRouterHandler } from "../openrouter"
import { RouterProvider } from "../router-provider"
import type { ApiHandlerOptions } from "../../../shared/api"

vitest.mock("../utils/timeout-config", () => ({
	getApiRequestTimeout: vitest.fn(),
}))

vitest.mock("../../../utils/networkProxy", () => ({
	isProxyEnabled: vitest.fn(),
	getProxyConfig: vitest.fn(),
	getSystemProxyUrl: vitest.fn(),
}))

const { mockUndiciFetch } = vitest.hoisted(() => ({ mockUndiciFetch: vitest.fn() }))

vitest.mock("undici", () => ({
	Agent: vitest.fn().mockImplementation(function () {
		const instance = { __mockAgentDispatcher: true }
		const sink = globalThis as { __wiredDeadlineDispatchers?: unknown[] }
		sink.__wiredDeadlineDispatchers?.push(instance)
		return instance
	}),
	ProxyAgent: vitest.fn().mockImplementation(function (options: Record<string, unknown>) {
		const instance = { __mockProxyDispatcher: true, options }
		const sink = globalThis as { __wiredDeadlineDispatchers?: unknown[] }
		sink.__wiredDeadlineDispatchers?.push(instance)
		return instance
	}),
	EnvHttpProxyAgent: vitest.fn().mockImplementation(function (options: Record<string, unknown>) {
		const instance = { __mockEnvProxyDispatcher: true, options }
		const sink = globalThis as { __wiredDeadlineDispatchers?: unknown[] }
		sink.__wiredDeadlineDispatchers?.push(instance)
		return instance
	}),
	fetch: mockUndiciFetch,
}))

import { getApiRequestTimeout } from "../utils/timeout-config"
import { getProxyConfig, getSystemProxyUrl, isProxyEnabled } from "../../../utils/networkProxy"
import { clearAllMocks } from "../../../test-utils/reset"

const mockOpenAIConstructor = vitest.fn()
const mockAzureOpenAIConstructor = vitest.fn()

vitest.mock("openai", () => {
	return {
		__esModule: true,
		default: vitest.fn().mockImplementation(function (config: unknown) {
			mockOpenAIConstructor(config)
			return {
				baseURL: (config as { baseURL?: string })?.baseURL,
				chat: {
					completions: {
						create: vitest.fn(),
					},
				},
			}
		}),
		AzureOpenAI: vitest.fn().mockImplementation(function (config: unknown) {
			mockAzureOpenAIConstructor(config)
			return {
				baseURL: (config as { baseURL?: string })?.baseURL,
				chat: {
					completions: {
						create: vitest.fn(),
					},
				},
			}
		}),
	}
})

const testModelInfo: ModelInfo = {
	maxTokens: 4096,
	contextWindow: 128000,
	supportsImages: false,
	supportsPromptCache: false,
	inputPrice: 0.5,
	outputPrice: 1.5,
}

class TestOpenAiCompatibleProvider extends BaseOpenAiCompatibleProvider<"test-model"> {
	constructor(apiKey: string) {
		super({
			providerName: "TestProvider",
			baseURL: "https://test.example.com/v1",
			defaultProviderModelId: "test-model",
			providerModels: { "test-model": testModelInfo },
			apiKey,
		})
	}
}

class TestRouterProvider extends RouterProvider {
	constructor() {
		super({
			options: {},
			name: "litellm" as never,
			baseURL: "https://router.example.com/v1",
			apiKey: "test-key",
			defaultModelId: "test-model",
			defaultModelInfo: testModelInfo,
		})
	}

	override getModel(): { id: string; info: ModelInfo } {
		return { id: "test-model", info: testModelInfo }
	}

	override async *createMessage(): AsyncGenerator<never> {
		// The constructor wiring under test never calls createMessage.
	}
}

function lastConstructorConfig(mock: ReturnType<typeof vitest.fn>): Record<string, unknown> | undefined {
	return mock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined
}

function wiredDispatchers(): unknown[] {
	const sink = globalThis as { __wiredDeadlineDispatchers?: unknown[] }
	if (!sink.__wiredDeadlineDispatchers) {
		sink.__wiredDeadlineDispatchers = []
	}
	return sink.__wiredDeadlineDispatchers
}

const NON_DEFAULT_BUDGET_MS = 123000

function expectDeadlineWiring(config: Record<string, unknown> | undefined): void {
	expect(config?.timeout).toBe(NON_DEFAULT_BUDGET_MS)
	expect(config?.fetch).toBe(mockUndiciFetch)
	const fetchOptions = config?.fetchOptions as { dispatcher?: unknown } | undefined
	expect(fetchOptions).toBeDefined()
	expect(wiredDispatchers()).toHaveLength(1)
	expect(fetchOptions?.dispatcher).toBe(wiredDispatchers()[0])
}

describe("client construction receives the request deadline dispatcher", () => {
	beforeEach(() => {
		clearAllMocks()
		vitest.mocked(getApiRequestTimeout).mockReturnValue(NON_DEFAULT_BUDGET_MS)
		vitest.mocked(isProxyEnabled).mockReturnValue(false)
		vitest.mocked(getSystemProxyUrl).mockReturnValue(undefined)
		vitest.mocked(getProxyConfig).mockReturnValue({
			enabled: false,
			serverUrl: "http://127.0.0.1:8888",
			tlsInsecure: false,
			isDebugMode: false,
		})
		wiredDispatchers().splice(0)
	})

	it.each([
		[
			"plain OpenAI",
			{
				apiModelId: "gpt-4",
				openAiModelId: "gpt-4",
				openAiBaseUrl: "http://localhost:8080/v1",
				openAiApiKey: "test-key",
			},
			mockOpenAIConstructor,
		],
		[
			"Azure /openai/v1",
			{
				apiModelId: "gpt-4",
				openAiModelId: "gpt-4",
				openAiBaseUrl: "https://myresource.openai.azure.com/openai/v1",
				openAiApiKey: "test-key",
			},
			mockOpenAIConstructor,
		],
		[
			"Azure AI Inference",
			{
				apiModelId: "gpt-4",
				openAiModelId: "gpt-4",
				openAiBaseUrl: "https://myendpoint.services.ai.azure.com",
				openAiApiKey: "test-key",
			},
			mockOpenAIConstructor,
		],
		[
			"Azure OpenAI",
			{
				apiModelId: "gpt-4",
				openAiModelId: "gpt-4",
				openAiBaseUrl: "https://myresource.openai.azure.com",
				openAiApiKey: "test-key",
				openAiUseAzure: true,
			},
			mockAzureOpenAIConstructor,
		],
	])("wires the deadline into the %s client", (_label, options, mockConstructor) => {
		new OpenAiHandler(options as ApiHandlerOptions)

		expectDeadlineWiring(lastConstructorConfig(mockConstructor))
	})

	it.each([
		["LM Studio", () => new LmStudioHandler({ apiModelId: "test-model" } as ApiHandlerOptions)],
		["OpenRouter", () => new OpenRouterHandler({ apiModelId: "test-model" } as ApiHandlerOptions)],
		["router provider base", () => new TestRouterProvider()],
		["OpenAI-compatible base provider", () => new TestOpenAiCompatibleProvider("test-api-key")],
	])("wires the deadline into the %s client", (_label, construct) => {
		construct()

		expectDeadlineWiring(lastConstructorConfig(mockOpenAIConstructor))
	})

	it("wires a proxied deadline dispatcher into the base provider while the debug proxy is active", () => {
		vitest.mocked(isProxyEnabled).mockReturnValue(true)
		vitest.mocked(getProxyConfig).mockReturnValue({
			enabled: true,
			serverUrl: "http://127.0.0.1:9999",
			tlsInsecure: false,
			isDebugMode: true,
		})

		new TestOpenAiCompatibleProvider("test-api-key")

		const config = lastConstructorConfig(mockOpenAIConstructor)
		expectDeadlineWiring(config)
		const dispatcher = (config?.fetchOptions as { dispatcher?: { options?: Record<string, unknown> } })?.dispatcher
		expect(dispatcher?.options).toStrictEqual({
			uri: "http://127.0.0.1:9999",
			headersTimeout: NON_DEFAULT_BUDGET_MS,
			bodyTimeout: NON_DEFAULT_BUDGET_MS,
		})
	})

	it.each([
		[
			"plain OpenAI",
			{
				apiModelId: "gpt-4",
				openAiModelId: "gpt-4",
				openAiBaseUrl: "http://localhost:8080/v1",
				openAiApiKey: "test-key",
			},
		],
		[
			"Azure AI Inference",
			{
				apiModelId: "gpt-4",
				openAiModelId: "gpt-4",
				openAiBaseUrl: "https://myendpoint.services.ai.azure.com",
				openAiApiKey: "test-key",
			},
		],
	])("wires a proxied deadline dispatcher into the %s client while the debug proxy is active", (_label, options) => {
		vitest.mocked(isProxyEnabled).mockReturnValue(true)
		vitest.mocked(getProxyConfig).mockReturnValue({
			enabled: true,
			serverUrl: "http://127.0.0.1:9999",
			tlsInsecure: false,
			isDebugMode: true,
		})

		new OpenAiHandler(options as ApiHandlerOptions)

		// The debug proxy keeps its proxy and gains the deadlines. A
		// plain init (no fetch, no dispatcher) would lose one of them.
		expectDeadlineWiring(lastConstructorConfig(mockOpenAIConstructor))
	})
})
