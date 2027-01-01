// npx vitest run api/providers/fetchers/__tests__/mock-model-list-fallback.spec.ts

import axios from "axios"

import { getNanoGptModels } from "../nanogpt"
import { getOpenRouterModelEndpoints, getOpenRouterModels } from "../openrouter"
import { getVercelAiGatewayModels } from "../vercel-ai-gateway"

vitest.mock("axios")

const FLAG = "E2E_MOCK_MODEL_LIST_FALLBACK"

// Every real-network catalog fetcher the mock e2e host reaches: the two
// OpenRouter catalog reads plus the Vercel AI Gateway and NanoGPT catalogs
// the background cache refresh fans out to at activation. Under the mock
// flag none of them may issue a request: a runner-network stall would hold
// each fetch to the 15s abort bound and starve the 30s e2e wait budget.
const catalogFetchers = [
	{
		name: "getOpenRouterModels",
		call: () => getOpenRouterModels(),
		response: {
			data: {
				data: [
					{
						id: "test/mock-model",
						name: "Mock Model",
						description: "Mock description",
						context_length: 1000,
						max_completion_tokens: 200,
						architecture: { input_modalities: ["text"], output_modalities: ["text"] },
						pricing: { prompt: "0.000003", completion: "0.000015" },
					},
				],
			},
		},
		expected: {
			"test/mock-model": {
				maxTokens: 200,
				contextWindow: 1000,
				supportsImages: false,
				supportsPromptCache: false,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: undefined,
				cacheReadsPrice: undefined,
				description: "Mock description",
				supportsReasoningEffort: false,
				supportedParameters: [],
			},
		},
	},
	{
		name: "getOpenRouterModelEndpoints",
		call: () => getOpenRouterModelEndpoints("openai/gpt-4.1"),
		response: {
			data: {
				data: {
					id: "openai/gpt-4.1",
					name: "Mock GPT",
					architecture: { input_modalities: ["text"], output_modalities: ["text"] },
					endpoints: [
						{
							provider_name: "Mock Provider",
							tag: "mock-provider",
							name: "Mock Provider",
							description: "Mock endpoint",
							context_length: 1000,
							max_completion_tokens: 200,
							pricing: { prompt: "0.000003", completion: "0.000015" },
						},
					],
				},
			},
		},
		expected: {
			"mock-provider": {
				maxTokens: 200,
				contextWindow: 1000,
				supportsImages: false,
				supportsPromptCache: false,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: undefined,
				cacheReadsPrice: undefined,
				description: "Mock endpoint",
				supportsReasoningEffort: undefined,
				supportedParameters: undefined,
			},
		},
	},
	{
		name: "getVercelAiGatewayModels",
		call: () => getVercelAiGatewayModels(),
		response: {
			data: {
				object: "list",
				data: [
					{
						id: "test/mock-model",
						object: "model",
						owned_by: "test",
						name: "Mock Model",
						description: "Mock description",
						context_window: 1000,
						max_tokens: 200,
						type: "language",
						pricing: { input: "0.000003", output: "0.000015" },
					},
				],
			},
		},
		expected: {
			"test/mock-model": {
				maxTokens: 200,
				contextWindow: 1000,
				supportsImages: false,
				supportsPromptCache: false,
				inputPrice: 3,
				outputPrice: 15,
				cacheWritesPrice: undefined,
				cacheReadsPrice: undefined,
				description: "Mock description",
			},
		},
	},
	{
		name: "getNanoGptModels",
		call: () => getNanoGptModels(),
		response: {
			data: {
				data: [
					{
						id: "test/mock-model",
						name: "Mock Model",
						context_length: 1000,
						max_output_tokens: 200,
						capabilities: { tool_calling: true },
						pricing: { prompt: 3, completion: 15 },
					},
				],
			},
		},
		expected: {
			"test/mock-model": {
				contextWindow: 1000,
				maxTokens: 200,
				supportsPromptCache: false,
				displayName: "Mock Model",
				inputPrice: 3,
				outputPrice: 15,
			},
		},
	},
] as const

describe("mock model list fallback", () => {
	const originalFlag = process.env[FLAG]

	beforeEach(() => {
		vi.mocked(axios.get).mockReset()
	})

	afterEach(() => {
		if (originalFlag === undefined) {
			delete process.env[FLAG]
		} else {
			process.env[FLAG] = originalFlag
		}
	})

	describe("flag set (mock e2e)", () => {
		beforeEach(() => {
			process.env[FLAG] = "true"
			// Reject so an unguarded fetch fails fast and visibly instead of
			// hanging the suite on a transport that never settles.
			vi.mocked(axios.get).mockRejectedValue(new Error("REAL-NETWORK-MISS"))
		})

		it.each(catalogFetchers)("$name resolves without any network request", async ({ call }) => {
			const models = await call()
			expect(vi.mocked(axios.get)).not.toHaveBeenCalled()
			expect(models).toStrictEqual({})
		})
	})

	describe("flag unset (product runs keep the real fetch)", () => {
		beforeEach(() => {
			delete process.env[FLAG]
		})

		it.each(catalogFetchers)("$name issues its request when the flag is absent", async ({ call }) => {
			vi.mocked(axios.get).mockRejectedValueOnce(new Error("REAL-NETWORK-MISS"))
			await call()
			expect(vi.mocked(axios.get)).toHaveBeenCalled()
		})
	})

	// The guard compares against the exact string "true". Pin that a defined
	// "false" value keeps the real fetch, so a truthiness check cannot pass.
	// Assert the returned record, not only the request. A fetcher that calls
	// the network but returns {} for "false" must fail this test.
	describe('flag "false" (a defined non-true value keeps the real fetch)', () => {
		beforeEach(() => {
			process.env[FLAG] = "false"
		})

		it.each(catalogFetchers)(
			'$name returns the mocked catalog when the flag is "false"',
			async ({ call, response, expected }) => {
				vi.mocked(axios.get).mockResolvedValueOnce(response)
				const models = await call()
				expect(vi.mocked(axios.get)).toHaveBeenCalledTimes(1)
				expect(models).toStrictEqual(expected)
			},
		)
	})
})
