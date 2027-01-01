// npx vitest src/components/ui/hooks/__tests__/useSelectedModel.spec.ts

import React from "react"
import { QueryClientProvider } from "@tanstack/react-query"

import { createTestQueryClient } from "@/utils/test-utils"
import { renderHook } from "@testing-library/react"
import type { Mock } from "vitest"

import {
	ProviderSettings,
	ModelInfo,
	type ModelRecord,
	type RouterModels,
	anthropicModels,
	BEDROCK_1M_CONTEXT_MODEL_IDS,
	BEDROCK_DEFAULT_CONTEXT,
	BEDROCK_MAX_TOKENS,
	bedrockModels,
	litellmDefaultModelInfo,
	inferDefaultModelId,
	inferDefaultModelInfo,
	kenariDefaultModelId,
	kenariDefaultModelInfo,
	nanoGptDefaultModelId,
	nanoGptDefaultModelInfo,
	openAiModelInfoSaneDefaults,
	openAiNativeDefaultModelId,
	openAiNativeModels,
	minimaxDefaultModelId,
	minimaxModels,
	friendliDefaultModelId,
	friendliModels,
	fireworksDefaultModelId,
	fireworksModels,
	basetenDefaultModelId,
	basetenModels,
	sambaNovaDefaultModelId,
	sambaNovaModels,
	deepSeekDefaultModelId,
	deepSeekModels,
	openRouterDefaultModelId,
	vscodeLlmModels,
	githubCopilotLanguageModel,
	vscodeLlmDefaultModelId,
	moonshotDefaultModelId,
	moonshotModels,
	kimiCodeDefaultModelInfo,
	lMStudioDefaultModelInfo,
	opencodeGoDefaultModelInfo,
	getZAiModels,
	mainlandZAiDefaultModelId,
	providerIdentifiers,
	zooGatewayDefaultModelId,
	zooPassDefaultModelId,
	retiredProviderIdentifiers,
} from "@roo-code/types"

import { useSelectedModel } from "../useSelectedModel"
import { useRouterModels } from "../useRouterModels"
import { useOpenRouterModelProviders } from "../useOpenRouterModelProviders"
import { useLmStudioModels } from "../useLmStudioModels"
import { useOllamaModels } from "../useOllamaModels"
import { useGitHubCopilotModels } from "../useGitHubCopilotModels"

import { useVsCodeLmModels } from "../useVsCodeLmModels"

vi.mock("../useVsCodeLmModels")
vi.mock("../useRouterModels")
vi.mock("../useOpenRouterModelProviders")
vi.mock("../useLmStudioModels")
vi.mock("../useOllamaModels")
vi.mock("../useGitHubCopilotModels")

const mockUseRouterModels = useRouterModels as Mock<typeof useRouterModels>
const mockUseOpenRouterModelProviders = useOpenRouterModelProviders as Mock<typeof useOpenRouterModelProviders>
const mockUseLmStudioModels = useLmStudioModels as Mock<typeof useLmStudioModels>
const mockUseOllamaModels = useOllamaModels as Mock<typeof useOllamaModels>
const mockUseGitHubCopilotModels = useGitHubCopilotModels as Mock<typeof useGitHubCopilotModels>

type TestRouterModels = Partial<Record<keyof RouterModels, ModelRecord | null>>
type QueryResultOptions = { isLoading?: boolean; isError?: boolean }

const createQueryResult = <TData>(data: TData, options: QueryResultOptions = {}) => ({
	data,
	isLoading: options.isLoading ?? false,
	isError: options.isError ?? false,
})

// React Query exposes a discriminated union with additional runtime fields; these tests only need the stable query state fields.
const createRouterModelsResult = (
	data: TestRouterModels | undefined,
	options?: QueryResultOptions,
): ReturnType<typeof useRouterModels> => createQueryResult(data, options) as ReturnType<typeof useRouterModels>

const createOpenRouterModelProvidersResult = (
	data: Record<string, ModelInfo> | undefined,
	options?: QueryResultOptions,
): ReturnType<typeof useOpenRouterModelProviders> =>
	createQueryResult(data, options) as ReturnType<typeof useOpenRouterModelProviders>

const createLocalModelsResult = (
	data: ModelRecord | undefined,
	options?: QueryResultOptions,
): ReturnType<typeof useLmStudioModels> => createQueryResult(data, options) as ReturnType<typeof useLmStudioModels>

const createWrapper = () => {
	const queryClient = createTestQueryClient()
	return ({ children }: { children: React.ReactNode }) =>
		React.createElement(QueryClientProvider, { client: queryClient }, children)
}

describe("useSelectedModel", () => {
	beforeEach(() => {
		mockUseLmStudioModels.mockClear()
		mockUseOllamaModels.mockClear()
		mockUseLmStudioModels.mockReturnValue(createLocalModelsResult({}))
		mockUseOllamaModels.mockReturnValue(createLocalModelsResult({}))
		mockUseGitHubCopilotModels.mockReturnValue({ data: undefined } as ReturnType<typeof useGitHubCopilotModels>)
		vi.mocked(useVsCodeLmModels).mockReturnValue({ data: undefined } as ReturnType<typeof useVsCodeLmModels>)
	})

	const dynamicProviderCases = [
		[providerIdentifiers.requesty, "requestyModelId"],
		[providerIdentifiers.unbound, "unboundModelId"],
		[providerIdentifiers.vercelAiGateway, "vercelAiGatewayModelId"],
		[providerIdentifiers.opencodeGo, "opencodeGoModelId"],
		[providerIdentifiers.zooPass, "zooPassModelId"],
		[providerIdentifiers.zooGateway, "zooGatewayModelId"],
	] as const
	const configuredModelInfo: ModelInfo = { contextWindow: 1, supportsPromptCache: false }

	describe.each([
		["Zoo Gateway", providerIdentifiers.zooGateway, "zooGatewayModelId", zooGatewayDefaultModelId],
		["Zoo Pass", providerIdentifiers.zooPass, "zooPassModelId", zooPassDefaultModelId],
	] as const)("%s model selection", (_name, provider, modelIdKey, defaultModelId) => {
		beforeEach(() => {
			mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))
		})

		it.each([
			["lists other models", { [provider]: { "vendor/available": configuredModelInfo } }, {}],
			["is empty", {}, {}],
			["fails to load", undefined, { isError: true }],
			["is still loading", undefined, { isLoading: true }],
		])("keeps the configured model when the catalog %s", (_case, data, state) => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult(data, state))

			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: provider, [modelIdKey]: "vendor/unavailable" }),
				{ wrapper: createWrapper() },
			)

			expect(result.current.id).toBe("vendor/unavailable")
			expect(result.current.info).toBeUndefined()
		})

		it("has no model information for an unlisted ID that is also an object property", () => {
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({ [provider]: { "vendor/available": configuredModelInfo } }),
			)

			const { result } = renderHook(() => useSelectedModel({ apiProvider: provider, [modelIdKey]: "toString" }), {
				wrapper: createWrapper(),
			})

			expect(result.current.id).toBe("toString")
			expect(result.current.info).toBeUndefined()
		})

		it.each([undefined, ""])("uses the provider default when the model setting is %j", (modelId) => {
			const otherProviderInfo: ModelInfo = { contextWindow: 2, supportsPromptCache: true }
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({
					[providerIdentifiers.zooGateway]: { [defaultModelId]: otherProviderInfo },
					[providerIdentifiers.zooPass]: { [defaultModelId]: otherProviderInfo },
					[provider]: { [defaultModelId]: configuredModelInfo },
				}),
			)

			const { result } = renderHook(() => useSelectedModel({ apiProvider: provider, [modelIdKey]: modelId }), {
				wrapper: createWrapper(),
			})

			expect(result.current.id).toBe(defaultModelId)
			expect(result.current.info).toEqual(configuredModelInfo)
		})
	})

	describe("OpenAI Native model selection", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({}))
			mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))
		})

		it.each([false, true])("uses the canonical default with router loading=%s", (isLoading) => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult(isLoading ? undefined : {}, { isLoading }))

			const { result } = renderHook(() => useSelectedModel({ apiProvider: providerIdentifiers.openaiNative }), {
				wrapper: createWrapper(),
			})

			expect(result.current.id).toBe(openAiNativeDefaultModelId)
			expect(result.current.info).toEqual(openAiNativeModels[openAiNativeDefaultModelId])
			expect(result.current.isLoading).toBe(false)
		})

		it("preserves an explicitly configured model even when it is the former fallback", () => {
			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: providerIdentifiers.openaiNative, apiModelId: "gpt-4o" }),
				{ wrapper: createWrapper() },
			)

			expect(result.current.id).toBe("gpt-4o")
			expect(result.current.info).toEqual(openAiNativeModels["gpt-4o"])
		})
	})

	it.each(dynamicProviderCases)("uses router data for %s", (provider, modelIdKey) => {
		const modelInfo: ModelInfo = { contextWindow: 42_000, supportsPromptCache: false }
		mockUseRouterModels.mockReturnValue(createRouterModelsResult({ [provider]: { model: modelInfo } }))
		mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))

		const apiConfiguration = {
			apiProvider: provider,
			[modelIdKey]: "model",
		} as ProviderSettings
		const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

		expect(result.current.id).toBe("model")
		expect(result.current.info).toEqual(modelInfo)
	})

	it.each([
		[providerIdentifiers.lmstudio, "lmStudioModelId"],
		[providerIdentifiers.ollama, "ollamaModelId"],
	] as const)("passes the configured model ID to the %s model hook", (provider, modelIdKey) => {
		mockUseRouterModels.mockReturnValue(createRouterModelsResult({}))
		mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))
		mockUseLmStudioModels.mockReturnValue(createLocalModelsResult({ "configured-model": configuredModelInfo }))
		mockUseOllamaModels.mockReturnValue(createLocalModelsResult({ "configured-model": configuredModelInfo }))

		const { result } = renderHook(
			() => useSelectedModel({ apiProvider: provider, [modelIdKey]: "configured-model" }),
			{ wrapper: createWrapper() },
		)

		expect(result.current.id).toBe("configured-model")
		if (provider === providerIdentifiers.lmstudio) {
			expect(mockUseLmStudioModels).toHaveBeenCalledWith("configured-model")
		} else {
			expect(mockUseOllamaModels).toHaveBeenCalledWith("configured-model")
		}
	})

	it.each([
		[providerIdentifiers.lmstudio, "lmStudioModelId", lMStudioDefaultModelInfo],
		[providerIdentifiers.ollama, "ollamaModelId", undefined],
	] as const)("applies local model metadata for %s", (provider, modelIdKey, defaultInfo) => {
		const modelId = "configured-model"
		const modelInfo: ModelInfo = {
			maxTokens: 12_000,
			contextWindow: 100_000,
			supportsImages: false,
			supportsPromptCache: false,
		}
		mockUseRouterModels.mockReturnValue(createRouterModelsResult({}))
		mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))
		if (provider === providerIdentifiers.lmstudio) {
			mockUseLmStudioModels.mockReturnValue(createLocalModelsResult({ [modelId]: modelInfo }))
		} else {
			mockUseOllamaModels.mockReturnValue(createLocalModelsResult({ [modelId]: modelInfo }))
		}

		const apiConfiguration = {
			apiProvider: provider,
			[modelIdKey]: modelId,
			...(provider === providerIdentifiers.ollama ? { ollamaNumCtx: 32_000 } : {}),
		} as ProviderSettings
		const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

		expect(result.current.id).toBe(modelId)
		expect(result.current.info).toEqual(
			provider === providerIdentifiers.lmstudio
				? { ...defaultInfo, ...modelInfo }
				: { ...modelInfo, contextWindow: 32_000 },
		)
	})

	it.each([retiredProviderIdentifiers.cerebras, retiredProviderIdentifiers.geminiCli])(
		"falls back to the OpenRouter default for retired provider %s",
		(apiProvider) => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({}))
			mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))

			const { result } = renderHook(() => useSelectedModel({ apiProvider }), {
				wrapper: createWrapper(),
			})

			expect(result.current.id).toBe(openRouterDefaultModelId)
			expect(result.current.info).toBeUndefined()
		},
	)

	it("uses OpenCode Go default model information when the router catalog is empty", () => {
		mockUseRouterModels.mockReturnValue(createRouterModelsResult({ [providerIdentifiers.opencodeGo]: {} }))
		mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))

		const { result } = renderHook(() => useSelectedModel({ apiProvider: providerIdentifiers.opencodeGo }), {
			wrapper: createWrapper(),
		})

		expect(result.current.info).toEqual(opencodeGoDefaultModelInfo)
	})

	it.each([providerIdentifiers.deepseek, providerIdentifiers.moonshot])(
		"prefers router data over static data for %s",
		(provider) => {
			const modelInfo: ModelInfo = { contextWindow: 42_000, supportsPromptCache: false }
			const modelId = provider === providerIdentifiers.deepseek ? "deepseek-v4-pro" : moonshotDefaultModelId
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ [provider]: { [modelId]: modelInfo } }))
			mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))

			const { result } = renderHook(() => useSelectedModel({ apiProvider: provider, apiModelId: modelId }), {
				wrapper: createWrapper(),
			})

			expect(result.current.id).toBe(modelId)
			expect(result.current.info).toEqual(modelInfo)
		},
	)

	it("selects static vision metadata when the DeepSeek catalog is unavailable", () => {
		const modelId = "deepseek-v4-flash-vision-exp"
		mockUseRouterModels.mockReturnValue(createRouterModelsResult({ [providerIdentifiers.deepseek]: null }))
		mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))

		const { result } = renderHook(
			() => useSelectedModel({ apiProvider: providerIdentifiers.deepseek, apiModelId: modelId }),
			{ wrapper: createWrapper() },
		)

		expect(result.current.id).toBe(modelId)
		expect(result.current.info).toEqual(deepSeekModels[modelId])
		expect(result.current.info?.supportsImages).toBe(true)
	})

	it.each([providerIdentifiers.deepseek, providerIdentifiers.moonshot])(
		"falls back to static data when the %s router catalog is null",
		(provider) => {
			const modelId = provider === providerIdentifiers.deepseek ? deepSeekDefaultModelId : moonshotDefaultModelId
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ [provider]: null }))
			mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))

			const { result } = renderHook(() => useSelectedModel({ apiProvider: provider, apiModelId: modelId }), {
				wrapper: createWrapper(),
			})

			expect(result.current.id).toBe(modelId)
			if (provider === providerIdentifiers.deepseek) {
				expect(result.current.info).toEqual(deepSeekModels[deepSeekDefaultModelId])
			} else {
				expect(result.current.info).toEqual(moonshotModels[modelId as keyof typeof moonshotModels])
			}
		},
	)

	it("uses router data for Poe", () => {
		const modelInfo: ModelInfo = { contextWindow: 42_000, supportsPromptCache: false }
		mockUseRouterModels.mockReturnValue(
			createRouterModelsResult({ [providerIdentifiers.poe]: { model: modelInfo } }),
		)
		mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))

		const { result } = renderHook(
			() => useSelectedModel({ apiProvider: providerIdentifiers.poe, apiModelId: "model" }),
			{ wrapper: createWrapper() },
		)

		expect(result.current.info).toEqual(modelInfo)
	})

	describe("OpenRouter provider merging", () => {
		it("should merge base model info with specific provider info when both exist", () => {
			const baseModelInfo: ModelInfo = {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsImages: false,
				supportsPromptCache: false,
			}

			const specificProviderInfo: ModelInfo = {
				maxTokens: 8192, // Different value that should override
				contextWindow: 16384, // Different value that should override
				supportsImages: true, // Different value that should override
				supportsPromptCache: true, // Different value that should override
				inputPrice: 0.001,
				outputPrice: 0.002,
				description: "Provider-specific description",
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {
						"test-model": baseModelInfo,
					},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {
					"test-provider": specificProviderInfo,
				},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "test-model",
				openRouterSpecificProvider: "test-provider",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("test-model")
			expect(result.current.info).toEqual({
				maxTokens: 8192, // From specific provider (overrides base)
				contextWindow: 16384, // From specific provider (overrides base)
				supportsImages: true, // From specific provider (overrides base)
				supportsPromptCache: true, // From specific provider (overrides base)
				inputPrice: 0.001,
				outputPrice: 0.002,
				description: "Provider-specific description",
			})
		})

		it("should fall back to default when configured model doesn't exist in available models", () => {
			const specificProviderInfo: ModelInfo = {
				maxTokens: 8192,
				contextWindow: 16384,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 0.001,
				outputPrice: 0.002,
				description: "Provider-specific description",
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {
						"anthropic/claude-sonnet-4.5": {
							maxTokens: 8192,
							contextWindow: 200_000,
							supportsImages: true,
							supportsPromptCache: true,
							inputPrice: 3.0,
							outputPrice: 15.0,
							cacheWritesPrice: 3.75,
							cacheReadsPrice: 0.3,
						},
					},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {
					"test-provider": specificProviderInfo,
				},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "test-model", // This model doesn't exist in available models
				openRouterSpecificProvider: "test-provider",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			// Should fall back to provider default since "test-model" doesn't exist
			expect(result.current.id).toBe("anthropic/claude-sonnet-4.5")
			// Should still use specific provider info for the default model if specified
			expect(result.current.info).toEqual({
				...{
					maxTokens: 8192,
					contextWindow: 200_000,
					supportsImages: true,
					supportsPromptCache: true,
					inputPrice: 3.0,
					outputPrice: 15.0,
					cacheWritesPrice: 3.75,
					cacheReadsPrice: 0.3,
				},
				...specificProviderInfo,
			})
		})

		it("should demonstrate the merging behavior validates the comment about missing fields", () => {
			const baseModelInfo: ModelInfo = {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsImages: false,
				supportsPromptCache: false,
				cacheWritesPrice: 0.1,
				cacheReadsPrice: 0.01,
			}

			const specificProviderInfo: Partial<ModelInfo> = {
				inputPrice: 0.001,
				outputPrice: 0.002,
				description: "Provider-specific description",
				maxTokens: 8192, // Override this one
				supportsImages: true, // Override this one
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {
						"test-model": baseModelInfo,
					},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: { "test-provider": specificProviderInfo as ModelInfo },
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "test-model",
				openRouterSpecificProvider: "test-provider",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("test-model")
			expect(result.current.info).toEqual({
				// Fields from base model that provider doesn't have
				contextWindow: 8192, // From base (provider doesn't override)
				supportsPromptCache: false, // From base (provider doesn't override)
				cacheWritesPrice: 0.1, // From base (provider doesn't have)
				cacheReadsPrice: 0.01, // From base (provider doesn't have)

				// Fields overridden by provider
				maxTokens: 8192, // From provider (overrides base)
				supportsImages: true, // From provider (overrides base)

				// Fields only in provider
				inputPrice: 0.001, // From provider (base doesn't have)
				outputPrice: 0.002, // From provider (base doesn't have)
				description: "Provider-specific description", // From provider (base doesn't have)
			})
		})

		it("should use base model info when no specific provider is configured", () => {
			const baseModelInfo: ModelInfo = {
				maxTokens: 4096,
				contextWindow: 8192,
				supportsImages: false,
				supportsPromptCache: false,
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: { "test-model": baseModelInfo },
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "test-model",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("test-model")
			expect(result.current.info).toEqual(baseModelInfo)
		})

		it("should fall back to default when configured model and provider don't exist", () => {
			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {
						"anthropic/claude-sonnet-4.5": {
							// Default model - using correct default model name
							maxTokens: 8192,
							contextWindow: 200_000,
							supportsImages: true,
							supportsPromptCache: true,
							inputPrice: 3.0,
							outputPrice: 15.0,
							cacheWritesPrice: 3.75,
							cacheReadsPrice: 0.3,
						},
					},
					requesty: {},
					litellm: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "non-existent-model",
				openRouterSpecificProvider: "non-existent-provider",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			// Should fall back to provider default since "non-existent-model" doesn't exist
			expect(result.current.id).toBe("anthropic/claude-sonnet-4.5")
			// Should use base model info since provider doesn't exist
			expect(result.current.info).toEqual({
				maxTokens: 8192,
				contextWindow: 200_000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 3.0,
				outputPrice: 15.0,
				cacheWritesPrice: 3.75,
				cacheReadsPrice: 0.3,
			})
		})
	})

	describe("loading and error states", () => {
		it("should set loading when router models are loading for the default OpenRouter provider", () => {
			mockUseRouterModels.mockReturnValue({
				data: undefined,
				isLoading: true,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: false,
			} as any)

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel({}), { wrapper })

			expect(result.current.isLoading).toBe(true)
		})

		it("should set loading when OpenRouter provider metadata is loading for the default provider", () => {
			mockUseRouterModels.mockReturnValue({
				data: { openrouter: {}, requesty: {}, litellm: {} },
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: undefined,
				isLoading: true,
				isError: false,
			} as any)

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel({}), { wrapper })

			expect(result.current.isLoading).toBe(true)
		})

		it("should set error when router models error for the default OpenRouter provider", () => {
			mockUseRouterModels.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: true,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel({}), { wrapper })

			expect(result.current.isError).toBe(true)
		})
	})

	describe("default behavior", () => {
		it("should return OpenRouter default when no configuration is provided", () => {
			mockUseRouterModels.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: false,
			} as any)

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel({}), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.openrouter)
			expect(result.current.id).toBe(openRouterDefaultModelId)
			expect(result.current.info).toBeUndefined()
		})
	})

	describe("anthropic provider with 1M context", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: undefined,
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should apply 1M pricing tier for Claude Sonnet 4.6 when enabled", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "claude-sonnet-4-6",
				anthropicBeta1MContext: true,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("claude-sonnet-4-6")
			expect(result.current.info?.contextWindow).toBe(1_000_000)
			expect(result.current.info?.inputPrice).toBe(6.0)
			expect(result.current.info?.outputPrice).toBe(22.5)
		})

		it("should apply 1M pricing tier for Claude Opus 4.6 when enabled", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.anthropic,
				apiModelId: "claude-opus-4-6",
				anthropicBeta1MContext: true,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("claude-opus-4-6")
			expect(result.current.info?.contextWindow).toBe(1_000_000)
			expect(result.current.info?.inputPrice).toBe(10.0)
			expect(result.current.info?.outputPrice).toBe(37.5)
		})

		it.each([providerIdentifiers.anthropic, providerIdentifiers.fakeAi] as const)(
			"should explicitly resolve configured models for %s",
			(apiProvider) => {
				const apiConfiguration: ProviderSettings = {
					apiProvider,
					apiModelId: "claude-sonnet-4-6",
				}

				const wrapper = createWrapper()
				const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

				expect(result.current.provider).toBe(apiProvider)
				expect(result.current.id).toBe("claude-sonnet-4-6")
				expect(result.current.info).toEqual(anthropicModels["claude-sonnet-4-6"])
			},
		)
	})

	it.each([
		[undefined, true, false, 1, 3],
		[undefined, false, true, 1.1, 3.3],
		["foundation-model/amazon.ergo-1.0", false, true, 1.1, 3.3],
		["inference-profile/global.amazon.ergo-1.0", false, true, 1, 3],
		["inference-profile/us.amazon.ergo-1.0", true, false, 1.1, 3.3],
		["application-inference-profile/example", false, false, 1.1, 3.3],
		["prompt-router/example", false, false, 1.1, 3.3],
	] as const)(
		"shows Ergo prices for %s with Global=%s and cross-region=%s",
		(resource, awsUseGlobalInference, awsUseCrossRegionInference, inputPrice, outputPrice) => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({}))
			mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))
			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.bedrock,
						apiModelId: resource ? "custom-arn" : "amazon.ergo-1.0",
						awsCustomArn: resource ? `arn:aws:bedrock:us-east-1:123456789012:${resource}` : undefined,
						awsCustomArnBaseModelId: "amazon.ergo-1.0",
						awsRegion: resource ? "eu-west-1" : "us-east-1",
						awsUseGlobalInference,
						awsUseCrossRegionInference,
					}),
				{ wrapper: createWrapper() },
			)
			expect(result.current.info).toMatchObject({ inputPrice, outputPrice })
		},
	)

	describe("bedrock provider with 1M context", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ openrouter: {}, requesty: {}, litellm: {} }))

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should enable 1M context window for Bedrock Claude Sonnet 4 when awsBedrock1MContext is true", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.bedrock,
				apiModelId: BEDROCK_1M_CONTEXT_MODEL_IDS[0],
				awsBedrock1MContext: true,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe(BEDROCK_1M_CONTEXT_MODEL_IDS[0])
			expect(result.current.info?.contextWindow).toBe(1_000_000)
		})

		it("should use default context window for Bedrock Claude Sonnet 4 when awsBedrock1MContext is false", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.bedrock,
				apiModelId: BEDROCK_1M_CONTEXT_MODEL_IDS[0],
				awsBedrock1MContext: false,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe(BEDROCK_1M_CONTEXT_MODEL_IDS[0])
			expect(result.current.info?.contextWindow).toBe(200_000)
		})

		it("should not affect context window for non-Claude Sonnet 4 Bedrock models", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.bedrock,
				apiModelId: "anthropic.claude-3-5-sonnet-20241022-v2:0",
				awsBedrock1MContext: true,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("anthropic.claude-3-5-sonnet-20241022-v2:0")
			expect(result.current.info?.contextWindow).toBe(200_000)
		})
	})

	describe("bedrock provider with custom ARN", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ openrouter: {}, requesty: {}, litellm: {} }))

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should enable supportsPromptCache for custom-arn model", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.bedrock,
				apiModelId: "custom-arn",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("custom-arn")
			expect(result.current.info?.supportsPromptCache).toBe(true)
		})

		it("should enable supportsImages for custom-arn model", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.bedrock,
				apiModelId: "custom-arn",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("custom-arn")
			expect(result.current.info?.supportsImages).toBe(true)
		})

		const renderCustomArn = (settings: Partial<ProviderSettings>) => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.bedrock,
				apiModelId: "custom-arn",
				awsCustomArn: "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abcd1234efgh",
				...settings,
			}
			return renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() }).result.current
		}

		it("uses the selected base model's info for a custom ARN", () => {
			const { id, info } = renderCustomArn({ awsCustomArnBaseModelId: "anthropic.claude-opus-5-5" })

			expect(id).toBe("custom-arn")
			expect(info).toMatchObject({
				contextWindow: 1_000_000,
				maxTokens: bedrockModels["anthropic.claude-opus-5-5"].maxTokens,
				supportsTemperature: false,
				supportsReasoningBinary: true,
			})
		})

		it("applies the 1M context option to a custom ARN base model that supports it", () => {
			expect(renderCustomArn({ awsCustomArnBaseModelId: "anthropic.claude-opus-4-8" }).info?.contextWindow).toBe(
				bedrockModels["anthropic.claude-opus-4-8"].contextWindow,
			)
			expect(
				renderCustomArn({ awsCustomArnBaseModelId: "anthropic.claude-opus-4-8", awsBedrock1MContext: true })
					.info?.contextWindow,
			).toBe(1_000_000)
		})

		it("uses the 1M pricing tier for a custom ARN base model when 1M context is enabled", () => {
			const opus48: ModelInfo = bedrockModels["anthropic.claude-opus-4-8"]
			const tier = opus48.tiers?.[0]
			expect(tier?.inputPrice).toBeGreaterThan(opus48.inputPrice ?? 0)

			expect(
				renderCustomArn({ awsCustomArnBaseModelId: "anthropic.claude-opus-4-8", awsBedrock1MContext: true })
					.info,
			).toMatchObject({
				inputPrice: tier?.inputPrice,
				outputPrice: tier?.outputPrice,
				cacheWritesPrice: tier?.cacheWritesPrice,
				cacheReadsPrice: tier?.cacheReadsPrice,
			})
			expect(renderCustomArn({ awsCustomArnBaseModelId: "anthropic.claude-opus-4-8" }).info?.inputPrice).toBe(
				opus48.inputPrice,
			)
		})

		it("keeps standard pricing with 1M context for a custom ARN base model without a pricing tier", () => {
			const sonnet45: ModelInfo = bedrockModels["anthropic.claude-sonnet-4-5-20250929-v1:0"]
			expect(sonnet45.tiers).toBeUndefined()

			expect(
				renderCustomArn({
					awsCustomArnBaseModelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
					awsBedrock1MContext: true,
				}).info,
			).toMatchObject({
				contextWindow: 1_000_000,
				inputPrice: sonnet45.inputPrice,
				outputPrice: sonnet45.outputPrice,
				cacheWritesPrice: sonnet45.cacheWritesPrice,
				cacheReadsPrice: sonnet45.cacheReadsPrice,
			})
		})

		it("applies a configured context window to a listed custom ARN base model", () => {
			expect(
				renderCustomArn({
					awsCustomArnBaseModelId: "anthropic.claude-opus-5-5",
					awsModelContextWindow: 400_000,
				}).info?.contextWindow,
			).toBe(400_000)
		})

		it("detects the base model from an inference profile ARN that names it", () => {
			const { info } = renderCustomArn({
				awsCustomArn: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8",
			})

			expect(info?.maxTokens).toBe(bedrockModels["anthropic.claude-opus-4-8"].maxTokens)
		})

		it("uses the provider fallback for an explicit Other choice even when the ARN names a model", () => {
			const { info } = renderCustomArn({
				awsCustomArn: "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-opus-4-8",
				awsCustomArnBaseModelId: "other",
			})

			expect(info).toMatchObject({ contextWindow: BEDROCK_DEFAULT_CONTEXT, maxTokens: BEDROCK_MAX_TOKENS })
		})

		it("uses the named model of a foundation-model ARN regardless of the selected base model", () => {
			const { info } = renderCustomArn({
				awsCustomArn: "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-5-sonnet-20241022-v2:0",
				awsCustomArnBaseModelId: "anthropic.claude-opus-5-5",
			})

			expect(info?.maxTokens).toBe(bedrockModels["anthropic.claude-3-5-sonnet-20241022-v2:0"].maxTokens)
		})

		it("uses the provider fallback and user limits when the base model is not listed", () => {
			expect(renderCustomArn({}).info).toMatchObject({
				contextWindow: BEDROCK_DEFAULT_CONTEXT,
				maxTokens: BEDROCK_MAX_TOKENS,
			})
			expect(renderCustomArn({ awsModelContextWindow: 32_000, modelMaxTokens: 2048 }).info).toMatchObject({
				contextWindow: 32_000,
				maxTokens: 2048,
			})
		})
	})

	describe("litellm provider", () => {
		beforeEach(() => {
			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should use litellmDefaultModelInfo as fallback when routerModels.litellm is empty", () => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ openrouter: {}, requesty: {}, litellm: {} }))

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.litellm,
				litellmModelId: "some-model",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.litellm)
			// Should preserve configured model ID since "some-model" doesn't exist in empty litellm models
			expect(result.current.id).toBe("some-model")
			// Should use litellmDefaultModelInfo as fallback
			expect(result.current.info).toEqual(litellmDefaultModelInfo)
		})

		it("should return an empty model ID when the list is empty and no model is configured", () => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ openrouter: {}, requesty: {}, litellm: {} }))

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.litellm,
				// litellmModelId intentionally omitted
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.litellm)
			// LiteLLM has no inherent default; with nothing configured the ID is empty rather than a phantom model
			expect(result.current.id).toBe("")
			expect(result.current.info).toEqual(litellmDefaultModelInfo)
		})

		it("preserves the selected model when the list transitions from populated to empty", () => {
			// Primary user-visible scenario: a "Sync Models" click momentarily empties the
			// router-models list before the refreshed list arrives. The selection must be held
			// across that transition rather than reset.
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({
					openrouter: {},
					requesty: {},
					litellm: {
						"my-custom-model": {
							maxTokens: 4096,
							contextWindow: 8192,
							supportsImages: false,
							supportsPromptCache: false,
						},
					},
				}),
			)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.litellm,
				litellmModelId: "my-custom-model",
			}

			const wrapper = createWrapper()
			const { result, rerender } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			// Initially the configured model resolves from the populated list.
			expect(result.current.id).toBe("my-custom-model")

			// Simulate the list emptying mid-sync.
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ openrouter: {}, requesty: {}, litellm: {} }))
			rerender()

			// Selection is preserved through the empty window.
			expect(result.current.id).toBe("my-custom-model")
		})

		it("preserves a configured model ID that is absent from the populated list", () => {
			// Regression: LiteLLM is a proxy whose users may configure aliases or models
			// that the fetched /models list does not include (custom aliases, incomplete or
			// stale listings). The configured ID is the user's explicit selection and must
			// not be replaced by a hardcoded default, which made the settings screen appear
			// to ignore model ID changes.
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({
					openrouter: {},
					requesty: {},
					litellm: {
						"existing-model": {
							maxTokens: 4096,
							contextWindow: 8192,
							supportsImages: false,
							supportsPromptCache: false,
						},
					},
				}),
			)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.litellm,
				litellmModelId: "non-existing-model",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.litellm)
			// The configured ID is preserved even though it is absent from the fetched list
			expect(result.current.id).toBe("non-existing-model")
			// Model info falls back to litellmDefaultModelInfo since the model is not in router models
			expect(result.current.info).toEqual(litellmDefaultModelInfo)
		})

		it("falls back to the default model ID only when nothing is configured but a list exists", () => {
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({
					openrouter: {},
					requesty: {},
					litellm: {
						"existing-model": {
							maxTokens: 4096,
							contextWindow: 8192,
							supportsImages: false,
							supportsPromptCache: false,
						},
					},
				}),
			)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.litellm,
				// litellmModelId intentionally omitted
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			// Nothing configured: fall back to the provider default so the picker shows a selection
			expect(result.current.id).toBe("claude-3-7-sonnet-20250219")
			expect(result.current.info).toEqual(litellmDefaultModelInfo)
		})

		it("preserves a configured model ID when the router payload has no litellm entry", () => {
			// Regression: when the router-models payload lacks the litellm provider entry
			// (partial or failed response), the hook must not substitute the provider
			// default, which would silently replace the user's configured ID.
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({}))

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.litellm,
				litellmModelId: "my-litellm-alias",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.litellm)
			// The configured ID survives even though the payload has no litellm entry at all
			expect(result.current.id).toBe("my-litellm-alias")
			// No router info is available for the configured ID, so the fallback info applies
			expect(result.current.info).toEqual(litellmDefaultModelInfo)
		})

		it("should return routerModels info when model exists", () => {
			const customModelInfo: ModelInfo = {
				maxTokens: 16384,
				contextWindow: 128000,
				supportsImages: true,
				supportsPromptCache: true,
				description: "Custom LiteLLM model",
			}

			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({
					openrouter: {},
					requesty: {},
					litellm: { "custom-model": customModelInfo },
				}),
			)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.litellm,
				litellmModelId: "custom-model",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.litellm)
			expect(result.current.id).toBe("custom-model")
			expect(result.current.info).toEqual(customModelInfo)
		})

		it("resolves the configured model ID even when the router fetch errors", () => {
			// Regression guard: hasValidRouterData for LiteLLM now only requires
			// !isLoading, so a failed fetch (isError=true, isLoading=false) must
			// still resolve the hook and preserve the configured ID rather than
			// resetting to the provider default.
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult(undefined, { isLoading: false, isError: true }),
			)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.litellm,
				litellmModelId: "my-litellm-alias",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			// Configured ID preserved — a fetch failure must not reset the user's selection.
			expect(result.current.id).toBe("my-litellm-alias")
			expect(result.current.info).toEqual(litellmDefaultModelInfo)
			// Callers that surface error banners still see the flag.
			expect(result.current.isError).toBe(true)
		})
	})

	describe("kenari provider", () => {
		beforeEach(() => {
			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should return routerModels info for the configured kenari model", () => {
			const customModelInfo: ModelInfo = {
				maxTokens: 32768,
				contextWindow: 1048576,
				supportsImages: false,
				supportsPromptCache: false,
				description: "GLM 5.2 via Kenari",
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {},
					kenari: {
						"glm-5-2": customModelInfo,
					},
				},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.kenari,
				kenariModelId: "glm-5-2",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.kenari)
			expect(result.current.id).toBe("glm-5-2")
			expect(result.current.info).toEqual(customModelInfo)
		})

		it("should use kenariDefaultModelInfo as fallback when routerModels.kenari is empty", () => {
			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {},
					kenari: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.kenari,
				kenariModelId: "some-model",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.kenari)
			// Falls back to the kenari default model ID when the router list is empty
			expect(result.current.id).toBe(kenariDefaultModelId)
			// Should use kenariDefaultModelInfo as fallback
			expect(result.current.info).toEqual(kenariDefaultModelInfo)
		})
	})

	describe("nanogpt provider", () => {
		it("uses dynamic metadata for the configured NanoGPT model", () => {
			const dynamicInfo: ModelInfo = {
				maxTokens: 16_384,
				contextWindow: 256_000,
				supportsPromptCache: false,
				description: "Dynamic NanoGPT model",
			}
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ nanogpt: { "openai/custom": dynamicInfo } }))
			mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))

			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.nanogpt,
						nanoGptModelId: "openai/custom",
					}),
				{ wrapper: createWrapper() },
			)

			expect(result.current.id).toBe("openai/custom")
			expect(result.current.info).toEqual(dynamicInfo)
		})

		it("uses NanoGPT's shared fallback when its dynamic catalog is empty", () => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ nanogpt: {} }))
			mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))

			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.nanogpt,
						nanoGptModelId: "missing-model",
					}),
				{ wrapper: createWrapper() },
			)

			expect(result.current.id).toBe(nanoGptDefaultModelId)
			expect(result.current.info).toEqual(nanoGptDefaultModelInfo)
		})
	})

	describe("infer provider", () => {
		it("uses the catalog metadata of the configured Infer route", () => {
			const routeInfo: ModelInfo = {
				maxTokens: 128_000,
				contextWindow: 1_000_000,
				supportsImages: true,
				supportsPromptCache: true,
				inputPrice: 5,
				outputPrice: 25,
				displayName: "test-model (Official)",
			}
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({ [providerIdentifiers.infer]: { "infer/test-model:official": routeInfo } }),
			)

			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.infer,
						inferModelId: "infer/test-model:official",
					}),
				{ wrapper: createWrapper() },
			)

			expect(result.current.id).toBe("infer/test-model:official")
			expect(result.current.info).toEqual(routeInfo)
		})

		it("uses Infer's shared fallback when its catalog is empty", () => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ [providerIdentifiers.infer]: {} }))

			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.infer,
						// inferModelId intentionally omitted
					}),
				{ wrapper: createWrapper() },
			)

			expect(result.current.id).toBe(inferDefaultModelId)
			expect(result.current.info).toEqual(inferDefaultModelInfo)
		})

		it("preserves a configured route that is absent from the fetched catalog", () => {
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({
					[providerIdentifiers.infer]: {
						"infer/test-model:low-cost": { contextWindow: 1_000_000, supportsPromptCache: true },
					},
				}),
			)

			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.infer,
						inferModelId: "infer/test-model:balanced",
					}),
				{ wrapper: createWrapper() },
			)

			// A route can leave the catalog for a while. Requests still use the stored
			// selector, so the picker shows it; only the metadata falls back.
			expect(result.current.id).toBe("infer/test-model:balanced")
			expect(result.current.info).toEqual(inferDefaultModelInfo)
		})

		it("preserves the configured route when the catalog fetch errors", () => {
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult(undefined, { isLoading: false, isError: true }),
			)

			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.infer,
						inferModelId: "infer/test-model:stable",
					}),
				{ wrapper: createWrapper() },
			)

			expect(result.current.id).toBe("infer/test-model:stable")
			expect(result.current.info).toEqual(inferDefaultModelInfo)
			expect(result.current.isError).toBe(true)
		})

		it("keeps the configured route while the catalog is loading", () => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult(undefined, { isLoading: true }))

			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.infer,
						inferModelId: "infer/test-model:stable",
					}),
				{ wrapper: createWrapper() },
			)

			expect(result.current.id).toBe("infer/test-model:stable")
			expect(result.current.info).toBeUndefined()
			expect(result.current.isLoading).toBe(true)
		})

		it("uses the default route while the catalog is loading and no route is configured", () => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult(undefined, { isLoading: true }))

			const { result } = renderHook(() => useSelectedModel({ apiProvider: providerIdentifiers.infer }), {
				wrapper: createWrapper(),
			})

			expect(result.current.id).toBe(inferDefaultModelId)
			expect(result.current.info).toBeUndefined()
		})
	})

	describe("openai provider", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ openrouter: {}, requesty: {}, litellm: {} }))

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should use openAiModelInfoSaneDefaults when no custom model info is provided", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.openai,
				openAiModelId: "gpt-4o",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.openai)
			expect(result.current.id).toBe("gpt-4o")
			expect(result.current.info).toEqual(openAiModelInfoSaneDefaults)
		})

		it("should return custom model info when provided", () => {
			const customModelInfo: ModelInfo = {
				maxTokens: 16384,
				contextWindow: 128000,
				supportsImages: true,
				supportsPromptCache: false,
				inputPrice: 0.01,
				outputPrice: 0.03,
				description: "Custom OpenAI-compatible model",
			}

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.openai,
				openAiModelId: "custom-model",
				openAiCustomModelInfo: customModelInfo,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.openai)
			expect(result.current.id).toBe("custom-model")
			expect(result.current.info).toEqual(customModelInfo)
		})

		it("should return custom model info as-is", () => {
			const customModelInfo: ModelInfo = {
				maxTokens: 8192,
				contextWindow: 32000,
				supportsImages: false,
				supportsPromptCache: false,
			}

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.openai,
				openAiModelId: "custom-model-no-tools",
				openAiCustomModelInfo: customModelInfo,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.openai)
			expect(result.current.id).toBe("custom-model-no-tools")
			expect(result.current.info).toEqual(customModelInfo)
		})
	})

	describe("minimax provider", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ openrouter: {}, requesty: {}, litellm: {} }))

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should return default minimax model when no custom model is specified", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.minimax,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.minimax)
			expect(result.current.id).toBe(minimaxDefaultModelId)
			expect(result.current.info).toEqual(minimaxModels[minimaxDefaultModelId])
		})

		it("should use custom model ID and info when model exists in minimaxModels", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.minimax,
				apiModelId: "MiniMax-M2.7",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.minimax)
			expect(result.current.id).toBe("MiniMax-M2.7")
			expect(result.current.info).toEqual(minimaxModels["MiniMax-M2.7"])
		})
	})

	describe("vscode-lm provider", () => {
		const reportedModels = (...models: Array<{ id: string; family: string; modelInfo?: ModelInfo }>) =>
			mockUseGitHubCopilotModels.mockReturnValue({
				data: models.map((model) => ({ vendor: githubCopilotLanguageModel.vendor, version: "1", ...model })),
			} as unknown as ReturnType<typeof useGitHubCopilotModels>)

		const selectCopilot = (selector: NonNullable<ProviderSettings["vsCodeLmModelSelector"]>) =>
			renderHook(() =>
				useSelectedModel({ apiProvider: providerIdentifiers.githubCopilot, vsCodeLmModelSelector: selector }),
			).result.current

		it("only subscribes to the Copilot list while Copilot is the active provider", () => {
			renderHook(() => useSelectedModel({ apiProvider: providerIdentifiers.vscodeLm }))
			expect(mockUseGitHubCopilotModels).toHaveBeenLastCalledWith(false)

			selectCopilot({ vendor: githubCopilotLanguageModel.vendor, id: "any" })
			expect(mockUseGitHubCopilotModels).toHaveBeenLastCalledWith(true)
		})

		it("keeps vision unknown until the host reports it, even for a model the catalog knows supports images", () => {
			const [curatedFamily] = Object.entries(vscodeLlmModels).find(([, entry]) => entry.supportsImages) ?? []
			expect(curatedFamily).toBeDefined()

			expect(
				selectCopilot({ vendor: githubCopilotLanguageModel.vendor, family: curatedFamily }).info
					?.supportsImages,
			).toBeUndefined()
		})

		it("keeps tool support unknown until the host reports it, even though the catalog marks every family", () => {
			const [curatedFamily] = Object.entries(vscodeLlmModels).find(([, entry]) => entry.supportsToolCalling) ?? []
			expect(curatedFamily).toBeDefined()

			expect(
				selectCopilot({ vendor: githubCopilotLanguageModel.vendor, family: curatedFamily }).info
					?.supportsToolCalling,
			).toBeUndefined()
		})

		it.each([true, false])("shows the host-reported tool support (%s) for the selected model", (reported) => {
			reportedModels({
				id: "dynamic-tools",
				family: "dynamic-tools",
				modelInfo: { contextWindow: 128000, supportsToolCalling: reported, supportsPromptCache: false },
			})

			expect(
				selectCopilot({ vendor: "copilot", id: "dynamic-tools", family: "dynamic-tools" }).info
					?.supportsToolCalling,
			).toBe(reported)
		})

		it("keeps missing Copilot image capability unknown instead of setting it to false", () => {
			expect(
				selectCopilot({ vendor: "copilot", id: "unknown-model", family: "unknown-model" }).info?.supportsImages,
			).toBeUndefined()
		})

		it("uses what the host reports for the selected model: context and vision", () => {
			reportedModels({
				id: "dynamic-vision",
				family: "dynamic-vision",
				modelInfo: { contextWindow: 260000, supportsImages: true, supportsPromptCache: false },
			})

			const selected = selectCopilot({ vendor: "copilot", id: "dynamic-vision", family: "dynamic-vision" })

			expect(selected.id).toBe("dynamic-vision")
			expect(selected.info).toMatchObject({
				contextWindow: 260000,
				supportsImages: true,
				supportsPromptCache: false,
			})
		})

		it("lets a host report of no vision override the curated catalog", () => {
			const [curatedFamily] = Object.entries(vscodeLlmModels).find(([, entry]) => entry.supportsImages) ?? []
			reportedModels({
				id: "text-only",
				family: curatedFamily!,
				modelInfo: { contextWindow: 1000, supportsImages: false, supportsPromptCache: false },
			})

			expect(
				selectCopilot({ vendor: "copilot", id: "text-only", family: curatedFamily }).info?.supportsImages,
			).toBe(false)
		})

		it("finds the reported model by family when the saved selector has no id", () => {
			reportedModels(
				{ id: "other", family: "other", modelInfo: { contextWindow: 1, supportsPromptCache: false } },
				{
					id: "by-family",
					family: "wanted-family",
					modelInfo: { contextWindow: 555, supportsPromptCache: false },
				},
			)

			const selected = selectCopilot({ vendor: "copilot", family: "wanted-family" })

			expect(selected.info?.contextWindow).toBe(555)
			expect(selected.id).toBe("copilot/wanted-family")
		})

		it("falls back to the default model id when nothing is selected yet", () => {
			const { result } = renderHook(() => useSelectedModel({ apiProvider: providerIdentifiers.githubCopilot }))
			expect(result.current.id).toBe(vscodeLlmDefaultModelId)
		})

		it("shows the window the extension enforces, not a larger curated one, before the host reports", () => {
			const [family, entry] =
				Object.entries(vscodeLlmModels).find(([, e]) => e.contextWindow !== e.maxInputTokens) ?? []
			expect(family).toBeDefined()

			const selected = selectCopilot({ vendor: githubCopilotLanguageModel.vendor, family })

			expect(selected.info?.contextWindow).toBe(entry!.maxInputTokens)
			expect(selected.info?.contextWindow).toBeLessThan(entry!.contextWindow)
		})

		it.each([
			["gemini-4-neon", 897718],
			["gemini-4-hydrogen", 897719],
			["gemini-4-carbon", 899900],
			["gpt-6.2-astra", 271119],
			["gpt-6.2-sol", 271119],
		] as const)("shows %s's accepted measured gauge budget until Copilot reports its own", (family, inputLimit) => {
			reportedModels({ id: "unrelated", family: "unrelated" })
			const { result, rerender } = renderHook(() =>
				useSelectedModel({
					apiProvider: providerIdentifiers.githubCopilot,
					vsCodeLmModelSelector: { vendor: "copilot", family },
				}),
			)
			expect(result.current.id).toBe(`copilot/${family}`)
			expect(result.current.info?.contextWindow).toBe(inputLimit)
			expect(result.current.info?.supportsImages).toBeUndefined()
			expect(result.current.info?.supportsToolCalling).toBeUndefined()
			expect(result.current.info?.supportsPromptCache).toBe(false)
			expect(selectCopilot({ vendor: "copilot", id: family }).info?.contextWindow).toBe(
				openAiModelInfoSaneDefaults.contextWindow,
			)

			reportedModels({
				id: family,
				family,
				modelInfo: {
					contextWindow: inputLimit - 1,
					supportsImages: false,
					supportsToolCalling: true,
					supportsPromptCache: false,
					inputPrice: 0,
					outputPrice: 0,
				},
			})
			rerender()
			expect(result.current.info).toMatchObject({
				contextWindow: inputLimit - 1,
				supportsImages: false,
				supportsToolCalling: true,
				supportsPromptCache: false,
				inputPrice: 0,
				outputPrice: 0,
			})
		})

		it("shows the approved Fable 5.2 catalog budget before Copilot reports a live model", () => {
			const selected = selectCopilot({ vendor: "copilot", family: "claude-fable-5.2" })
			expect(selected.info?.contextWindow).toBe(871793)
		})

		it.each([167790, 871793])("keeps Copilot's reported Fable 5.2 window of %s", (contextWindow) => {
			reportedModels({
				id: "fable",
				family: "claude-fable-5.2",
				modelInfo: { contextWindow, supportsPromptCache: false },
			})
			const selected = selectCopilot({ vendor: "copilot", id: "fable", family: "claude-fable-5.2" })
			expect(selected.info?.contextWindow).toBe(contextWindow)
		})

		it("does not let a reported model that says nothing about vision inherit the catalog's flag", () => {
			const [family] = Object.entries(vscodeLlmModels).find(([, e]) => e.supportsImages) ?? []
			// An unreported capability arrives with its key absent, as it does after crossing the message boundary.
			reportedModels({
				id: "silent",
				family: family!,
				modelInfo: { contextWindow: 1000, supportsPromptCache: false },
			})

			expect(selectCopilot({ vendor: "copilot", id: "silent", family }).info?.supportsImages).toBeUndefined()
		})

		it("keeps vision unknown for a saved model the host's list does not include", () => {
			const [family] = Object.entries(vscodeLlmModels).find(([, e]) => e.supportsImages) ?? []
			reportedModels({ id: "someone-else", family: "someone-else" })

			expect(selectCopilot({ vendor: "copilot", id: "not-listed", family }).info?.supportsImages).toBeUndefined()
		})

		it("picks the reported model matching the saved id, not merely the first one", () => {
			reportedModels(
				{ id: "other", family: "other", modelInfo: { contextWindow: 1, supportsPromptCache: false } },
				{ id: "wanted", family: "wanted", modelInfo: { contextWindow: 777, supportsPromptCache: false } },
			)

			expect(selectCopilot({ vendor: "copilot", id: "wanted" }).info?.contextWindow).toBe(777)
		})

		it("follows a refreshed report for the same selection", () => {
			reportedModels({ id: "m", family: "m", modelInfo: { contextWindow: 100, supportsPromptCache: false } })
			const { result, rerender } = renderHook(() =>
				useSelectedModel({
					apiProvider: providerIdentifiers.githubCopilot,
					vsCodeLmModelSelector: { vendor: "copilot", id: "m" },
				}),
			)
			expect(result.current.info?.contextWindow).toBe(100)

			reportedModels({ id: "m", family: "m", modelInfo: { contextWindow: 200, supportsPromptCache: false } })
			rerender()

			expect(result.current.info?.contextWindow).toBe(200)
		})

		beforeEach(() => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ openrouter: {}, requesty: {}, litellm: {} }))

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it.each([true, false, undefined])(
			"uses the generic host's image capability (%s), not the catalog",
			(supportsImages) => {
				vi.mocked(useVsCodeLmModels).mockReturnValue({
					data: [
						{
							vendor: "other",
							family: vscodeLlmDefaultModelId,
							modelInfo: { contextWindow: 100, supportsImages },
						},
					],
				} as ReturnType<typeof useVsCodeLmModels>)
				const { result } = renderHook(() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.vscodeLm,
						vsCodeLmModelSelector: { vendor: "other", family: vscodeLlmDefaultModelId },
					}),
				)
				expect(result.current.info?.supportsImages).toBe(supportsImages)
				expect(result.current.info?.contextWindow).toBe(vscodeLlmModels[vscodeLlmDefaultModelId].maxInputTokens)
				expect(useVsCodeLmModels).toHaveBeenLastCalledWith(true)
			},
		)

		it("does not request generic VS Code LM models for other providers", () => {
			renderHook(() => useSelectedModel({ apiProvider: providerIdentifiers.openaiNative }))
			expect(useVsCodeLmModels).toHaveBeenLastCalledWith(false)
		})

		it.each([
			{ vendor: "other", family: "unknown" },
			{ vendor: "wanted", family: "unknown", id: "missing" },
			{ vendor: "wanted", family: "unknown", version: "missing" },
		])("does not borrow image support from a different selector: %j", (selector) => {
			vi.mocked(useVsCodeLmModels).mockReturnValue({
				data: [
					{
						vendor: "wanted",
						family: "unknown",
						id: "present",
						version: "1",
						modelInfo: { contextWindow: 100, supportsImages: true },
					},
				],
			} as ReturnType<typeof useVsCodeLmModels>)
			const { result } = renderHook(() =>
				useSelectedModel({
					apiProvider: providerIdentifiers.vscodeLm,
					vsCodeLmModelSelector: selector,
				}),
			)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it.each([false, true])("keeps ambiguous generic selectors unknown (reverse order: %s)", (reverse) => {
			const models = [true, false].map((supportsImages) => ({
				vendor: "other",
				family: "shared-family",
				id: supportsImages ? "vision" : "text",
				version: "1",
				modelInfo: { contextWindow: 100, supportsImages },
			}))
			vi.mocked(useVsCodeLmModels).mockReturnValue({
				data: reverse ? models.reverse() : models,
			} as ReturnType<typeof useVsCodeLmModels>)

			const { result, rerender } = renderHook(
				({ selector }: { selector: ProviderSettings["vsCodeLmModelSelector"] }) =>
					useSelectedModel({ apiProvider: providerIdentifiers.vscodeLm, vsCodeLmModelSelector: selector }),
				{ initialProps: { selector: undefined as ProviderSettings["vsCodeLmModelSelector"] } },
			)
			expect(result.current.info?.supportsImages).toBeUndefined()
			rerender({ selector: { vendor: "other", family: "shared-family" } })
			expect(result.current.info?.supportsImages).toBeUndefined()

			for (const model of models) {
				const { id, vendor, family, version } = model
				rerender({ selector: { id, vendor, family, version } })
				expect(result.current.info?.supportsImages).toBe(model.modelInfo.supportsImages)
			}
		})

		it("enables an unlisted family when the host reports image support", () => {
			vi.mocked(useVsCodeLmModels).mockReturnValue({
				data: [{ vendor: "other", family: "unknown", modelInfo: { contextWindow: 100, supportsImages: true } }],
			} as ReturnType<typeof useVsCodeLmModels>)
			const { result } = renderHook(() =>
				useSelectedModel({
					apiProvider: providerIdentifiers.vscodeLm,
					vsCodeLmModelSelector: { vendor: "other", family: "unknown" },
				}),
			)
			expect(result.current.info?.supportsImages).toBe(true)
		})

		it("resolves a listed family's contextWindow to its maxInputTokens", () => {
			const family = vscodeLlmDefaultModelId
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.vscodeLm,
				vsCodeLmModelSelector: { vendor: "copilot", family },
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.vscodeLm)
			expect(result.current.id).toBe(`copilot/${family}`)
			// The bar and the condense gate share one source of truth: contextWindow === maxInputTokens.
			expect(result.current.info?.contextWindow).toBe(vscodeLlmModels[family].maxInputTokens)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		it.each([
			["claude-opus-4.8", 197897],
			["claude-opus-5.5", 677108],
			["claude-opus-5", 680456],
			["gpt-6-astra", 266789],
			["claude-sonnet-5.5", 680552],
			["claude-haiku-5.5", 99784],
			["grok-4.7", 199751],
			["gemini-4-argon", 953064],
			["vscModelF", 921736],
			["oswe-vscode-modelD", 127783],
			["gpt-6.1-sol", 269903],
			["gpt-5.6-sol-fast", 269903],
			["gpt-6.1-terra", 269123],
			["gpt-6-luna", 269122],
			["gpt-6-sol", 269122],
			["claude-fable-5.1", 660686],
			["claude-fable-5", 658785],
			["claude-fable-5.5", 660686],
			["grok-4.5", 199783],
			["grok-4.6", 199784],
			["gemini-3.7-flash", 935783],
			["gemini-3.8-flash", 955113],
			["gemini-3.6-flash", 935785],
			["gemini-4-neon", 897718],
			["gemini-4-hydrogen", 897719],
			["gemini-4-carbon", 899900],
			["gpt-6.2-astra", 271119],
			["gpt-6.2-sol", 271119],
		] as const)("pins %s to the %s assigned input budget, not its advertised window", (family, expected) => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.vscodeLm,
				vsCodeLmModelSelector: { vendor: "copilot", family },
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.vscodeLm)
			expect(result.current.id).toBe(`copilot/${family}`)
			expect(result.current.info?.contextWindow).toBe(expected)
			expect(result.current.info?.contextWindow).toBe(vscodeLlmModels[family].maxInputTokens)
			expect(result.current.info?.contextWindow).not.toBe(vscodeLlmModels[family].contextWindow)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})

		describe.each([
			["gemini-4-neon", 897718],
			["gemini-4-hydrogen", 897719],
			["gemini-4-carbon", 899900],
			["gpt-6.2-astra", 271119],
			["gpt-6.2-sol", 271119],
		] as const)("uses %s's measured gauge budget for any or missing vendor", (family, inputLimit) => {
			it.each(["copilot", "some-other-vendor", undefined])("with vendor %s", (vendor) => {
				const { result, rerender, unmount } = renderHook(
					() =>
						useSelectedModel({
							apiProvider: providerIdentifiers.vscodeLm,
							vsCodeLmModelSelector: { id: family, family, vendor },
						}),
					{ wrapper: createWrapper() },
				)
				expect(result.current.info?.contextWindow).toBe(inputLimit)
				vi.mocked(useVsCodeLmModels).mockReturnValue({
					data: [{ id: family, family, vendor, modelInfo: { contextWindow: 2_000_000 } }],
				} as ReturnType<typeof useVsCodeLmModels>)
				rerender()
				expect(result.current.info?.contextWindow).toBe(inputLimit)
				unmount()
			})
		})

		it.each(["copilot", "some-other-vendor"])("uses the same measured budget for vendor %s", (vendor) => {
			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.vscodeLm,
						vsCodeLmModelSelector: { vendor, family: "gpt-6-astra" },
					}),
				{ wrapper: createWrapper() },
			)
			expect(result.current.info?.contextWindow).toBe(266789)
			expect(result.current.id).toBe(`${vendor}/gpt-6-astra`)
		})

		it.each([
			["copilot", 871793],
			["copilotcli", 167790],
			[undefined, 167790],
		] as const)("feeds the Fable 5.2 gauge for selector vendor %s", (vendor, expected) => {
			const selector = { vendor, family: "claude-fable-5.2", id: "claude-fable-5.2" }
			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: providerIdentifiers.vscodeLm, vsCodeLmModelSelector: selector }),
				{ wrapper: createWrapper() },
			)

			expect(result.current.info?.contextWindow).toBe(expected)
			expect(result.current.id).toBe(`${vendor}/claude-fable-5.2`)
			expect(selector).toEqual({ vendor, family: "claude-fable-5.2", id: "claude-fable-5.2" })
		})

		it.each([
			["copilot", 871793],
			["copilotcli", 167790],
			[undefined, 167790],
		] as const)(
			"feeds the Fable 5.2 gauge with live vendor %s when the selector omits family and vendor",
			(liveVendor, expected) => {
				vi.mocked(useVsCodeLmModels).mockReturnValue({
					data: [{ id: "claude-fable-5.2", family: "claude-fable-5.2", vendor: liveVendor }],
				} as ReturnType<typeof useVsCodeLmModels>)
				const { result } = renderHook(
					() =>
						useSelectedModel({
							apiProvider: providerIdentifiers.vscodeLm,
							vsCodeLmModelSelector: { id: "claude-fable-5.2" },
						}),
					{ wrapper: createWrapper() },
				)

				expect(result.current.info?.contextWindow).toBe(expected)
			},
		)

		it.each([
			{
				label: "live family and vendor conflict with the selector",
				live: { family: "claude-fable-5.2", vendor: "copilot" },
				selector: { family: "gpt-6-astra", vendor: "copilotcli" },
			},
			{
				label: "live family is present and selector supplies the missing live vendor",
				live: { family: "claude-fable-5.2", vendor: undefined },
				selector: { family: undefined, vendor: "copilot" },
			},
			{
				label: "live vendor is present and selector supplies the missing live family",
				live: { family: undefined, vendor: "copilot" },
				selector: { family: "claude-fable-5.2", vendor: undefined },
			},
		])("uses live identity with field-by-field selector fallback when $label", ({ live, selector }) => {
			vi.mocked(useVsCodeLmModels).mockReturnValue({
				data: [{ id: "fable", ...live }],
			} as ReturnType<typeof useVsCodeLmModels>)
			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.vscodeLm,
						vsCodeLmModelSelector: { id: "fable", ...selector },
					}),
				{ wrapper: createWrapper() },
			)

			expect(result.current.info?.contextWindow).toBe(871793)
		})

		it.each([
			{
				label: "several host models share the selector id",
				selector: { id: "fable", family: "claude-fable-5.2", vendor: "copilotcli" },
				models: [
					{ id: "fable", family: "claude-fable-5.2", vendor: "copilot" },
					{ id: "fable", family: "gpt-6-astra", vendor: "copilot" },
				],
				expected: 167790,
				supportsImages: undefined,
			},
			{
				label: "the selector id is absent from a non-empty host list",
				selector: { id: "missing", family: "claude-fable-5.2", vendor: "copilotcli" },
				models: [{ id: "listed", family: "claude-fable-5.2", vendor: "copilot" }],
				expected: 167790,
				supportsImages: undefined,
			},
			{
				label: "an empty selector id matches all defined identity fields",
				selector: { id: "", family: "claude-fable-5.2", vendor: "copilot", version: "v1" },
				models: [
					{ id: "other-version", family: "claude-fable-5.2", vendor: "copilot", version: "v2" },
					{
						id: "listed",
						family: "claude-fable-5.2",
						vendor: "copilot",
						version: "v1",
						modelInfo: { contextWindow: 871793, supportsPromptCache: false, supportsImages: true },
					},
				],
				expected: 871793,
				supportsImages: true,
			},
		])("resolves the D4 gauge budget when $label", ({ selector, models, expected, supportsImages }) => {
			vi.mocked(useVsCodeLmModels).mockReturnValue({
				data: models,
			} as ReturnType<typeof useVsCodeLmModels>)
			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: providerIdentifiers.vscodeLm, vsCodeLmModelSelector: selector }),
				{ wrapper: createWrapper() },
			)

			expect(result.current.info?.contextWindow).toBe(expected)
			expect(result.current.info?.supportsImages).toBe(supportsImages)
		})

		it("uses both live family and vendor when the selector names only an id", () => {
			vi.mocked(useVsCodeLmModels).mockReturnValue({
				data: [{ id: "fable", family: "claude-fable-5.2", vendor: "copilot" }],
			} as ReturnType<typeof useVsCodeLmModels>)
			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.vscodeLm,
						vsCodeLmModelSelector: { id: "fable" },
					}),
				{ wrapper: createWrapper() },
			)

			expect(result.current.info?.contextWindow).toBe(871793)
		})

		it("resolves a non-Fable family from the live model when the selector names only an id", () => {
			vi.mocked(useVsCodeLmModels).mockReturnValue({
				data: [{ id: "gemini-3.8-flash", family: "gemini-3.8-flash", vendor: "copilotcli" }],
			} as ReturnType<typeof useVsCodeLmModels>)
			const { result } = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.vscodeLm,
						vsCodeLmModelSelector: { id: "gemini-3.8-flash" },
					}),
				{ wrapper: createWrapper() },
			)

			expect(result.current.info?.contextWindow).toBe(955113)
		})

		it("falls back to the default model's window for an unlisted family (NOT 128000)", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.vscodeLm,
				vsCodeLmModelSelector: { vendor: "copilot", family: "totally-unknown-family" },
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			// A family miss must not use the 128000 sane-defaults window; use the default model's instead.
			expect(result.current.info?.contextWindow).not.toBe(128000)
			expect(result.current.info?.contextWindow).toBe(vscodeLlmModels[vscodeLlmDefaultModelId].maxInputTokens)
			expect(result.current.info?.supportsImages).toBeUndefined()
		})
	})

	describe("friendli provider", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({ openrouter: {}, requesty: {}, litellm: {}, friendli: {} }),
			)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should return default Friendli model when no custom model is specified", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.friendli,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.friendli)
			expect(result.current.id).toBe(friendliDefaultModelId)
			expect(result.current.info).toEqual(friendliModels[friendliDefaultModelId])
		})

		it("should use custom model ID and info when model exists in friendliModels", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.friendli,
				apiModelId: "zai-org/GLM-5.1",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.friendli)
			expect(result.current.id).toBe("zai-org/GLM-5.1")
			expect(result.current.info).toEqual(friendliModels["zai-org/GLM-5.1"])
		})

		it("should use static model info before router models load", () => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult(undefined, { isLoading: true }))
			const apiConfiguration: ProviderSettings = { apiProvider: providerIdentifiers.friendli }

			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

			expect(result.current.id).toBe(friendliDefaultModelId)
			expect(result.current.info).toEqual(friendliModels[friendliDefaultModelId])
		})

		it("should prefer fetched router model info", () => {
			const info = { maxTokens: 8192, contextWindow: 100_000, supportsPromptCache: false }
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ friendli: { "vendor/new-model": info } }))
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.friendli,
				apiModelId: "vendor/new-model",
			}

			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

			expect(result.current.id).toBe("vendor/new-model")
			expect(result.current.info).toEqual(info)
		})

		it("should use the default model for an empty model ID", () => {
			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: providerIdentifiers.friendli, apiModelId: "" }),
				{ wrapper: createWrapper() },
			)

			expect(result.current.id).toBe(friendliDefaultModelId)
			expect(result.current.info).toEqual(friendliModels[friendliDefaultModelId])
		})

		it("should use fetched metadata for the default model when the model ID is empty", () => {
			const info = { maxTokens: 8192, contextWindow: 123_456, supportsPromptCache: false }
			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({ friendli: { [friendliDefaultModelId]: info } }),
			)

			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: providerIdentifiers.friendli, apiModelId: "" }),
				{ wrapper: createWrapper() },
			)

			expect(result.current.id).toBe(friendliDefaultModelId)
			expect(result.current.info).toBe(info)
		})

		it.each(["toString", "constructor", "__proto__", "vendor/unknown"])(
			"should use sane defaults, not an inherited member, for %s missing from both catalogs",
			(apiModelId) => {
				const { result } = renderHook(
					() => useSelectedModel({ apiProvider: providerIdentifiers.friendli, apiModelId }),
					{ wrapper: createWrapper() },
				)

				expect(result.current.id).toBe(apiModelId)
				expect(result.current.info).toEqual(openAiModelInfoSaneDefaults)
			},
		)

		it("should resolve a fetched model whose upstream ID is __proto__", () => {
			const info = { contextWindow: 1000, supportsPromptCache: false }
			const fetched: Record<string, ModelInfo> = Object.create(null)
			fetched["__proto__"] = info
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ friendli: fetched }))

			const { result } = renderHook(
				() => useSelectedModel({ apiProvider: providerIdentifiers.friendli, apiModelId: "__proto__" }),
				{ wrapper: createWrapper() },
			)

			expect(result.current.info).toBe(info)
		})
	})

	describe("OpenAI-compatible static catalog providers (fireworks, baseten, sambanova)", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult({ openrouter: {}, requesty: {}, litellm: {} }))
			mockUseOpenRouterModelProviders.mockReturnValue(createOpenRouterModelProvidersResult({}))
		})

		const staticCatalogCases = [
			{
				apiProvider: providerIdentifiers.fireworks,
				defaultId: fireworksDefaultModelId,
				models: fireworksModels as Record<string, ModelInfo>,
				knownId: "accounts/fireworks/models/kimi-k2-instruct",
			},
			{
				apiProvider: providerIdentifiers.baseten,
				defaultId: basetenDefaultModelId,
				models: basetenModels as Record<string, ModelInfo>,
				knownId: Object.keys(basetenModels).find((id) => id !== basetenDefaultModelId)!,
			},
			{
				apiProvider: providerIdentifiers.sambanova,
				defaultId: sambaNovaDefaultModelId,
				models: sambaNovaModels as Record<string, ModelInfo>,
				knownId: Object.keys(sambaNovaModels).find((id) => id !== sambaNovaDefaultModelId)!,
			},
		]

		it.each(staticCatalogCases)(
			"returns the default $apiProvider model when no model is configured",
			({ apiProvider, defaultId, models }) => {
				const { result } = renderHook(() => useSelectedModel({ apiProvider }), { wrapper: createWrapper() })

				expect(result.current.provider).toBe(apiProvider)
				expect(result.current.id).toBe(defaultId)
				expect(result.current.info).toEqual(models[defaultId])
				expect(result.current.info).toBeDefined()
			},
		)

		it.each(staticCatalogCases)(
			"falls back to the default $apiProvider model when apiModelId is an empty string",
			({ apiProvider, defaultId, models }) => {
				const { result } = renderHook(() => useSelectedModel({ apiProvider, apiModelId: "" }), {
					wrapper: createWrapper(),
				})

				expect(result.current.id).toBe(defaultId)
				expect(result.current.info).toEqual(models[defaultId])
				expect(result.current.info).toBeDefined()
			},
		)

		it.each(staticCatalogCases)(
			"returns known $apiProvider catalog metadata",
			({ apiProvider, models, knownId }) => {
				expect(knownId).toBeDefined()
				const { result } = renderHook(() => useSelectedModel({ apiProvider, apiModelId: knownId }), {
					wrapper: createWrapper(),
				})

				expect(result.current.provider).toBe(apiProvider)
				expect(result.current.id).toBe(knownId)
				expect(result.current.info).toEqual(models[knownId])
			},
		)

		it.each([providerIdentifiers.fireworks, providerIdentifiers.baseten, providerIdentifiers.sambanova])(
			"honors a custom %s model ID with sane default metadata (not undefined info)",
			(apiProvider) => {
				// Regression: custom models had undefined info, so the task header fell back to a
				// context window of 1. The backend uses openAiModelInfoSaneDefaults, so the UI must too.
				const { result } = renderHook(
					() => useSelectedModel({ apiProvider, apiModelId: "some/custom-model-not-in-list" }),
					{ wrapper: createWrapper() },
				)

				expect(result.current.id).toBe("some/custom-model-not-in-list")
				expect(result.current.info).toEqual(openAiModelInfoSaneDefaults)
				expect(result.current.info?.contextWindow).toBeGreaterThan(1)
			},
		)

		describe.each([providerIdentifiers.fireworks, providerIdentifiers.baseten, providerIdentifiers.sambanova])(
			"%s inherited Object.prototype keys",
			(apiProvider) => {
				// An `in` check would match these keys on the prototype chain and return a function as `info`.
				it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
					"treats %s as a custom model ID with sane default metadata",
					(apiModelId) => {
						const { result } = renderHook(() => useSelectedModel({ apiProvider, apiModelId }), {
							wrapper: createWrapper(),
						})

						expect(result.current.id).toBe(apiModelId)
						expect(result.current.info).toEqual(openAiModelInfoSaneDefaults)
					},
				)
			},
		)
	})

	describe("Z AI provider", () => {
		it("uses the International Coding catalog when no API line is configured", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.zai,
				apiModelId: "glm-5.3-flash",
			}

			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

			expect(result.current.id).toBe("glm-5.3-flash")
			expect(result.current.info).toEqual(getZAiModels("international_coding")["glm-5.3-flash"])
			expect(result.current.info?.supportsImages).toBe(true)
		})

		it("uses the China Coding catalog for GLM-5.3", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.zai,
				apiModelId: "glm-5.3",
				zaiApiLine: "china_coding",
			}

			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

			expect(result.current.id).toBe("glm-5.3")
			expect(result.current.info).toEqual(getZAiModels("china_coding")["glm-5.3"])
			expect(result.current.info?.inputPrice).toBe(0.68)
		})

		it("uses the International API catalog for GLM-5.3", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.zai,
				apiModelId: "glm-5.3",
				zaiApiLine: "international_api",
			}

			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

			expect(result.current.id).toBe("glm-5.3")
			expect(result.current.info).toEqual(getZAiModels("international_api")["glm-5.3"])
		})

		it("resolves GLM-5.4 to its 1M context window instead of the 128k sane defaults", () => {
			// Regression: the context-window bar and the condense gate share this info;
			// an unknown GLM id used to fall back to openAiModelInfoSaneDefaults (128k).
			const internationalCoding = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.zai,
						apiModelId: "glm-5.4",
						zaiApiLine: "international_coding",
					}),
				{ wrapper: createWrapper() },
			)
			expect(internationalCoding.result.current.id).toBe("glm-5.4")
			expect(internationalCoding.result.current.info).toEqual(getZAiModels("international_coding")["glm-5.4"])
			expect(internationalCoding.result.current.info?.contextWindow).toBe(1_000_000)

			const chinaCoding = renderHook(
				() =>
					useSelectedModel({
						apiProvider: providerIdentifiers.zai,
						apiModelId: "glm-5.4",
						zaiApiLine: "china_coding",
					}),
				{ wrapper: createWrapper() },
			)
			expect(chinaCoding.result.current.id).toBe("glm-5.4")
			expect(chinaCoding.result.current.info).toEqual(getZAiModels("china_coding")["glm-5.4"])
			expect(chinaCoding.result.current.info?.inputPrice).toBe(0.68)
		})

		it("displays the configured model ID with sane defaults when it is not in the API line catalog", () => {
			expect(getZAiModels("china_api")["glm-5.3"]).toBeUndefined()

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.zai,
				apiModelId: "glm-5.3",
				zaiApiLine: "china_api",
			}

			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

			expect(result.current.id).toBe("glm-5.3")
			expect(result.current.info).toEqual(openAiModelInfoSaneDefaults)
		})

		it("displays a custom model ID that is in no Z.ai catalog", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.zai,
				apiModelId: "glm-custom-preview",
			}

			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

			expect(result.current.id).toBe("glm-custom-preview")
			expect(result.current.info).toEqual(openAiModelInfoSaneDefaults)
		})

		it("falls back to the API line default when no model is configured", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.zai,
				zaiApiLine: "china_api",
			}

			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

			expect(result.current.id).toBe(mainlandZAiDefaultModelId)
			expect(result.current.info).toEqual(getZAiModels("china_api")[mainlandZAiDefaultModelId])
		})

		it("falls back to the API line default when the configured model ID is empty", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.zai,
				apiModelId: "",
				zaiApiLine: "china_api",
			}

			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

			expect(result.current.id).toBe(mainlandZAiDefaultModelId)
			expect(result.current.info).toEqual(getZAiModels("china_api")[mainlandZAiDefaultModelId])
		})
	})

	describe("Kimi Code provider", () => {
		it("should use the Kimi Code default while router models are loading and no model is configured", () => {
			mockUseRouterModels.mockReturnValue(createRouterModelsResult(undefined, { isLoading: true }))

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.kimiCode,
			}

			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper: createWrapper() })

			expect(result.current.provider).toBe(providerIdentifiers.kimiCode)
			expect(result.current.id).toBe("kimi-for-coding")
			expect(result.current.info).toEqual(kimiCodeDefaultModelInfo)
			expect(result.current.isLoading).toBe(true)
		})

		it("should resolve the configured model from router models", () => {
			const modelInfo: ModelInfo = {
				...kimiCodeDefaultModelInfo,
				description: "Configured Kimi Code model",
			}

			mockUseRouterModels.mockReturnValue(
				createRouterModelsResult({ [providerIdentifiers.kimiCode]: { "kimi-for-coding": modelInfo } }),
			)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.kimiCode,
				apiModelId: "kimi-for-coding",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.kimiCode)
			expect(result.current.id).toBe("kimi-for-coding")
			expect(result.current.info).toEqual(modelInfo)
		})
	})

	it("should reject providers unsupported by model selection", () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
		const preventExpectedError = (event: ErrorEvent) => event.preventDefault()
		window.addEventListener("error", preventExpectedError)
		const apiConfiguration = {
			apiProvider: "unsupported-provider",
		} as unknown as ProviderSettings

		const wrapper = createWrapper()

		expect(() => renderHook(() => useSelectedModel(apiConfiguration), { wrapper })).toThrow(
			"Unsupported provider: unsupported-provider",
		)
		window.removeEventListener("error", preventExpectedError)
		consoleError.mockRestore()
	})

	describe("moonshot provider", () => {
		beforeEach(() => {
			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {},
					moonshot: {},
				},
				isLoading: false,
				isError: false,
			} as any)

			mockUseOpenRouterModelProviders.mockReturnValue({
				data: {},
				isLoading: false,
				isError: false,
			} as any)
		})

		it("should return default moonshot model when no custom model is specified", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.moonshot,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.provider).toBe(providerIdentifiers.moonshot)
			expect(result.current.id).toBe(moonshotDefaultModelId)
			expect(result.current.info).toEqual(moonshotModels[moonshotDefaultModelId])
		})

		it("should use router model override when routerModels.moonshot has the model", () => {
			const routerModelInfo: ModelInfo = {
				maxTokens: 32000,
				contextWindow: 262144,
				supportsImages: false,
				supportsPromptCache: true,
				inputPrice: 1.0,
				outputPrice: 5.0,
			}

			mockUseRouterModels.mockReturnValue({
				data: {
					openrouter: {},
					requesty: {},
					litellm: {},
					moonshot: {
						[moonshotDefaultModelId]: routerModelInfo,
					},
				},
				isLoading: false,
				isError: false,
			} as any)

			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.moonshot,
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe(moonshotDefaultModelId)
			// Router info takes precedence over static info
			expect(result.current.info).toEqual(routerModelInfo)
		})

		it("should fallback to default when model ID is not in static or router models", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.moonshot,
				apiModelId: "non-existent-model",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe(moonshotDefaultModelId)
			expect(result.current.info).toEqual(moonshotModels[moonshotDefaultModelId])
		})

		it("should use getValidatedModelId to return apiModelId when valid", () => {
			const apiConfiguration: ProviderSettings = {
				apiProvider: providerIdentifiers.moonshot,
				apiModelId: "kimi-k2-turbo-preview",
			}

			const wrapper = createWrapper()
			const { result } = renderHook(() => useSelectedModel(apiConfiguration), { wrapper })

			expect(result.current.id).toBe("kimi-k2-turbo-preview")
			expect(result.current.info).toEqual(moonshotModels["kimi-k2-turbo-preview"])
		})
	})
})
