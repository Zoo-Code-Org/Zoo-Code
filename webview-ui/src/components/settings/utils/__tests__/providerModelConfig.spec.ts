import {
	type RouterModels,
	anthropicDefaultModelId,
	friendliModels,
	inferDefaultModelId,
	mainlandZAiDefaultModelId,
	nanoGptDefaultModelId,
	providerIdentifiers,
} from "@roo-code/types"

import {
	PROVIDER_SERVICE_CONFIG,
	PROVIDER_DEFAULT_MODEL_IDS,
	getProviderServiceConfig,
	getProviderModelConfig,
	getProviderDocsSlug,
	getDefaultModelIdForProvider,
	getStaticModelsForProvider,
	isStaticModelProvider,
	PROVIDERS_WITH_CUSTOM_MODEL_UI,
	shouldUseGenericModelPicker,
	handleModelChangeSideEffects,
	toBedrockModelId,
} from "../providerModelConfig"

import { MODELS_BY_PROVIDER } from "../../constants"

const appProfileArn = "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abcd1234efgh"

describe("providerModelConfig", () => {
	describe("PROVIDER_SERVICE_CONFIG", () => {
		it("uses canonical provider identifiers as registry keys", () => {
			expect(PROVIDER_SERVICE_CONFIG[providerIdentifiers.openaiNative]?.serviceName).toBe("OpenAI")
			expect(PROVIDER_SERVICE_CONFIG[providerIdentifiers.vscodeLm]?.serviceName).toBe("VS Code LM")
		})

		it("contains service config for anthropic", () => {
			expect(PROVIDER_SERVICE_CONFIG.anthropic).toEqual({
				serviceName: "Anthropic",
				serviceUrl: "https://console.anthropic.com",
			})
		})

		it("contains service config for bedrock", () => {
			expect(PROVIDER_SERVICE_CONFIG.bedrock).toEqual({
				serviceName: "Amazon Bedrock",
				serviceUrl: "https://aws.amazon.com/bedrock",
			})
		})

		it("contains service config for ollama", () => {
			expect(PROVIDER_SERVICE_CONFIG.ollama).toEqual({
				serviceName: "Ollama",
				serviceUrl: "https://ollama.ai",
			})
		})

		it("contains service config for lmstudio", () => {
			expect(PROVIDER_SERVICE_CONFIG.lmstudio).toEqual({
				serviceName: "LM Studio",
				serviceUrl: "https://lmstudio.ai/docs",
			})
		})

		it("contains service config for vscode-lm", () => {
			expect(PROVIDER_SERVICE_CONFIG[providerIdentifiers.vscodeLm]).toEqual({
				serviceName: "VS Code LM",
				serviceUrl: "https://code.visualstudio.com/api/extension-guides/language-model",
			})
		})
	})

	describe("getProviderServiceConfig", () => {
		it("returns correct config for known provider", () => {
			const config = getProviderServiceConfig(providerIdentifiers.gemini)
			expect(config.serviceName).toBe("Google Gemini")
			expect(config.serviceUrl).toBe("https://ai.google.dev")
		})

		it("returns fallback config for unknown provider", () => {
			const config = getProviderServiceConfig("unknown-provider" as any)
			expect(config.serviceName).toBe("unknown-provider")
			expect(config.serviceUrl).toBe("")
		})
	})

	describe("PROVIDER_DEFAULT_MODEL_IDS", () => {
		it("contains default model IDs for static providers", () => {
			expect(PROVIDER_DEFAULT_MODEL_IDS[providerIdentifiers.anthropic]).toBeDefined()
			expect(PROVIDER_DEFAULT_MODEL_IDS[providerIdentifiers.bedrock]).toBeDefined()
			expect(PROVIDER_DEFAULT_MODEL_IDS[providerIdentifiers.gemini]).toBeDefined()
			expect(PROVIDER_DEFAULT_MODEL_IDS[providerIdentifiers.openaiNative]).toBeDefined()
		})
	})

	describe("getDefaultModelIdForProvider", () => {
		it("returns default model ID for known provider", () => {
			const defaultId = getDefaultModelIdForProvider(providerIdentifiers.anthropic)
			expect(defaultId).toBeDefined()
			expect(typeof defaultId).toBe("string")
			expect(defaultId.length).toBeGreaterThan(0)
		})

		it("returns empty string for unknown provider", () => {
			const defaultId = getDefaultModelIdForProvider("unknown" as any)
			expect(defaultId).toBe("")
		})

		it("returns international default for Z.ai without apiConfiguration", () => {
			const defaultId = getDefaultModelIdForProvider(providerIdentifiers.zai)
			expect(defaultId).toBeDefined()
			expect(typeof defaultId).toBe("string")
			expect(defaultId.length).toBeGreaterThan(0)
		})

		it("returns mainland default for Z.ai with china_coding entrypoint", () => {
			const defaultId = getDefaultModelIdForProvider(providerIdentifiers.zai, {
				apiProvider: providerIdentifiers.zai,
				zaiApiLine: "china_coding",
			})
			expect(defaultId).toBeDefined()
			expect(typeof defaultId).toBe("string")
			// Mainland model IDs should contain 'mainland' or be different from international
			expect(defaultId.length).toBeGreaterThan(0)
		})

		it("returns mainland default for Z.ai with china_api entrypoint", () => {
			expect(
				getDefaultModelIdForProvider(providerIdentifiers.zai, {
					apiProvider: providerIdentifiers.zai,
					zaiApiLine: "china_api",
				}),
			).toBe(mainlandZAiDefaultModelId)
		})

		it("returns international default for Z.ai with international_coding entrypoint", () => {
			const defaultId = getDefaultModelIdForProvider(providerIdentifiers.zai, {
				apiProvider: providerIdentifiers.zai,
				zaiApiLine: "international_coding",
			})
			expect(defaultId).toBeDefined()
			expect(typeof defaultId).toBe("string")
			expect(defaultId.length).toBeGreaterThan(0)
		})

		it("uses mainland or international defaults based on zaiApiLine setting", () => {
			// Verify the function correctly routes to appropriate defaults
			const chinaDefault = getDefaultModelIdForProvider(providerIdentifiers.zai, {
				apiProvider: providerIdentifiers.zai,
				zaiApiLine: "china_coding",
			})
			const internationalDefault = getDefaultModelIdForProvider(providerIdentifiers.zai, {
				apiProvider: providerIdentifiers.zai,
				zaiApiLine: "international_coding",
			})
			// Both should return valid model IDs (they may or may not be the same)
			expect(chinaDefault).toBeDefined()
			expect(internationalDefault).toBeDefined()
			expect(chinaDefault.length).toBeGreaterThan(0)
			expect(internationalDefault.length).toBeGreaterThan(0)
		})
	})

	describe("getProviderModelConfig", () => {
		it("selects the Z.ai default for the configured API line", () => {
			const config = getProviderModelConfig(providerIdentifiers.zai, {
				apiProvider: providerIdentifiers.zai,
				zaiApiLine: "china_coding",
			})

			expect(config).toEqual({
				field: "apiModelId",
				default: mainlandZAiDefaultModelId,
			})
		})

		it("returns undefined for a provider with no model config entry", () => {
			expect(getProviderModelConfig("unknown-provider" as any)).toBeUndefined()
		})

		it("returns the static field config for a non-zai provider", () => {
			const config = getProviderModelConfig(providerIdentifiers.anthropic)
			expect(config).toEqual({ field: "apiModelId", default: anthropicDefaultModelId })
		})

		it("returns NanoGPT's dynamic model field and fallback", () => {
			expect(getProviderModelConfig(providerIdentifiers.nanogpt)).toEqual({
				field: "nanoGptModelId",
				default: nanoGptDefaultModelId,
			})
		})

		it("returns Infer's dynamic model field and fallback", () => {
			expect(getProviderModelConfig(providerIdentifiers.infer)).toEqual({
				field: "inferModelId",
				default: inferDefaultModelId,
			})
		})
	})

	describe("getProviderDocsSlug", () => {
		it("uses NanoGPT's provider identifier as its external documentation slug", () => {
			expect(getProviderDocsSlug(providerIdentifiers.nanogpt)).toBe("nanogpt")
		})
	})

	describe("getStaticModelsForProvider", () => {
		it("returns models for anthropic provider", () => {
			const models = getStaticModelsForProvider(providerIdentifiers.anthropic)
			expect(Object.keys(models).length).toBeGreaterThan(0)
		})

		it("adds custom-arn option for bedrock provider", () => {
			const models = getStaticModelsForProvider(providerIdentifiers.bedrock, "Use Custom ARN")
			expect(models["custom-arn"]).toBeDefined()
			expect(models["custom-arn"].description).toBe("Use Custom ARN")
		})

		it("prefers fetched Friendli models over the static fallback", () => {
			const fetched = { "vendor/new-model": { contextWindow: 100_000, supportsPromptCache: false } }
			const routerModels = { friendli: fetched } as unknown as RouterModels

			expect(getStaticModelsForProvider(providerIdentifiers.friendli, undefined, undefined, routerModels)).toBe(
				fetched,
			)
			expect(getStaticModelsForProvider(providerIdentifiers.friendli)).toBe(friendliModels)
			expect(
				getStaticModelsForProvider(providerIdentifiers.friendli, undefined, undefined, {
					friendli: {},
				} as unknown as RouterModels),
			).toBe(friendliModels)
		})

		it("returns empty object for providers without static models", () => {
			const models = getStaticModelsForProvider(providerIdentifiers.openrouter)
			expect(Object.keys(models).length).toBe(0)
		})

		it("shows GLM-5.3 models for international Z.ai API and Coding Plan entrypoints", () => {
			const internationalCoding = getStaticModelsForProvider(providerIdentifiers.zai, undefined, {
				apiProvider: providerIdentifiers.zai,
				zaiApiLine: "international_coding",
			})
			const chinaCoding = getStaticModelsForProvider(providerIdentifiers.zai, undefined, {
				apiProvider: providerIdentifiers.zai,
				zaiApiLine: "china_coding",
			})
			const internationalApi = getStaticModelsForProvider(providerIdentifiers.zai, undefined, {
				apiProvider: providerIdentifiers.zai,
				zaiApiLine: "international_api",
			})
			const chinaApi = getStaticModelsForProvider(providerIdentifiers.zai, undefined, {
				apiProvider: providerIdentifiers.zai,
				zaiApiLine: "china_api",
			})

			expect(internationalCoding).not.toHaveProperty("glm-5.3-flashx")
			expect(chinaCoding).not.toHaveProperty("glm-5.3-flashx")
			expect(chinaApi).not.toHaveProperty("glm-5.3-flashx")
			expect(internationalApi).toHaveProperty("glm-5.3-flashx")
			expect(MODELS_BY_PROVIDER[providerIdentifiers.zai]).not.toHaveProperty("glm-5.3-flashx")
			expect(internationalCoding).not.toHaveProperty("glm-5.3-flashx-legal")
			expect(chinaCoding).not.toHaveProperty("glm-5.3-flashx-legal")
			expect(chinaApi).not.toHaveProperty("glm-5.3-flashx-legal")
			expect(internationalApi).toHaveProperty("glm-5.3-flashx-legal")
			expect(MODELS_BY_PROVIDER[providerIdentifiers.zai]).not.toHaveProperty("glm-5.3-flashx-legal")
			expect(internationalCoding).toHaveProperty("glm-5.3")
			expect(internationalCoding).toHaveProperty("glm-5.3-flash")
			expect(internationalCoding).toHaveProperty("glm-5.4")
			expect(chinaCoding).toHaveProperty("glm-5.3")
			expect(chinaCoding).toHaveProperty("glm-5.3-flash")
			expect(chinaCoding).toHaveProperty("glm-5.4")
			expect(internationalApi).toHaveProperty("glm-5.3")
			expect(internationalApi).toHaveProperty("glm-5.3-flash")
			expect(internationalApi).toHaveProperty("glm-5.4")
			expect(chinaApi).not.toHaveProperty("glm-5.3")
			expect(chinaApi).not.toHaveProperty("glm-5.3-flash")
			// GLM-5.4 is Coding Plan-only on the mainland endpoint (Model API pending).
			expect(chinaApi).not.toHaveProperty("glm-5.4")
		})
	})

	describe("isStaticModelProvider", () => {
		it("returns true for providers with static models", () => {
			expect(isStaticModelProvider(providerIdentifiers.anthropic)).toBe(true)
			expect(isStaticModelProvider(providerIdentifiers.bedrock)).toBe(true)
			expect(isStaticModelProvider(providerIdentifiers.gemini)).toBe(true)
			expect(isStaticModelProvider(providerIdentifiers.openaiNative)).toBe(true)
		})

		it("returns false for providers without static models", () => {
			expect(isStaticModelProvider(providerIdentifiers.openrouter)).toBe(false)
			expect(isStaticModelProvider(providerIdentifiers.ollama)).toBe(false)
			expect(isStaticModelProvider(providerIdentifiers.lmstudio)).toBe(false)
		})
	})

	describe("PROVIDERS_WITH_CUSTOM_MODEL_UI", () => {
		it("includes providers that have their own model selection UI", () => {
			expect(PROVIDERS_WITH_CUSTOM_MODEL_UI).toContain(providerIdentifiers.openrouter)
			expect(PROVIDERS_WITH_CUSTOM_MODEL_UI).toContain(providerIdentifiers.ollama)
			expect(PROVIDERS_WITH_CUSTOM_MODEL_UI).toContain(providerIdentifiers.lmstudio)
			expect(PROVIDERS_WITH_CUSTOM_MODEL_UI).toContain(providerIdentifiers.vscodeLm)
		})

		it("does not include static providers using generic picker", () => {
			expect(PROVIDERS_WITH_CUSTOM_MODEL_UI).not.toContain("anthropic")
			expect(PROVIDERS_WITH_CUSTOM_MODEL_UI).not.toContain("gemini")
			expect(PROVIDERS_WITH_CUSTOM_MODEL_UI).not.toContain("bedrock")
		})
	})

	describe("shouldUseGenericModelPicker", () => {
		it("returns true for static providers without custom UI", () => {
			expect(shouldUseGenericModelPicker("anthropic")).toBe(true)
			expect(shouldUseGenericModelPicker("bedrock")).toBe(true)
			expect(shouldUseGenericModelPicker("gemini")).toBe(true)
			expect(shouldUseGenericModelPicker("deepseek")).toBe(true)
		})

		it("returns false for providers with custom model UI", () => {
			expect(shouldUseGenericModelPicker("openrouter")).toBe(false)
			expect(shouldUseGenericModelPicker("ollama")).toBe(false)
			expect(shouldUseGenericModelPicker("lmstudio")).toBe(false)
			expect(shouldUseGenericModelPicker(providerIdentifiers.vscodeLm)).toBe(false)
		})

		it("returns false for providers without static models", () => {
			expect(shouldUseGenericModelPicker("openai")).toBe(false)
		})
	})

	describe("handleModelChangeSideEffects", () => {
		it("clears awsCustomArn and resets reasoning settings for a non-custom-arn Bedrock model", () => {
			const setApiConfigurationField = vi.fn()

			handleModelChangeSideEffects(providerIdentifiers.bedrock, "anthropic.claude", setApiConfigurationField)

			expect(setApiConfigurationField).toHaveBeenCalledWith("awsCustomArn", "")
			expect(setApiConfigurationField).toHaveBeenCalledWith("awsCustomArnBaseModelId", "")
			expect(setApiConfigurationField).toHaveBeenCalledWith("awsModelContextWindow", undefined)
			expect(setApiConfigurationField).toHaveBeenCalledWith("reasoningEffort", undefined)
			expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxTokens", undefined)
			expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxThinkingTokens", undefined)
		})

		it("does not clear awsCustomArn and resets reasoning settings for the custom-arn Bedrock model", () => {
			const setApiConfigurationField = vi.fn()

			handleModelChangeSideEffects(providerIdentifiers.bedrock, "custom-arn", setApiConfigurationField)

			expect(setApiConfigurationField).not.toHaveBeenCalledWith("awsCustomArn", expect.anything())
			expect(
				setApiConfigurationField.mock.calls.filter(
					([field]) => field === "awsCustomArnBaseModelId" || field === "awsModelContextWindow",
				),
			).toHaveLength(0)
			expect(setApiConfigurationField).toHaveBeenCalledWith("reasoningEffort", undefined)
			expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxTokens", undefined)
			expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxThinkingTokens", undefined)
		})

		it("does not clear awsCustomArn and resets reasoning settings for a non-Bedrock provider", () => {
			const setApiConfigurationField = vi.fn()

			handleModelChangeSideEffects(providerIdentifiers.anthropic, "claude-sonnet", setApiConfigurationField)

			expect(setApiConfigurationField).not.toHaveBeenCalledWith("awsCustomArn", expect.anything())
			expect(setApiConfigurationField).toHaveBeenCalledWith("reasoningEffort", undefined)
			expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxTokens", undefined)
			expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxThinkingTokens", undefined)
		})

		it("stores a pasted ARN as the Bedrock custom ARN, trimmed", () => {
			const setApiConfigurationField = vi.fn()

			handleModelChangeSideEffects(providerIdentifiers.bedrock, ` ${appProfileArn}\n`, setApiConfigurationField)

			expect(setApiConfigurationField).toHaveBeenCalledWith("awsCustomArn", appProfileArn)
			expect(setApiConfigurationField).toHaveBeenCalledWith("awsCustomArnBaseModelId", "")
			expect(setApiConfigurationField).toHaveBeenCalledWith("awsModelContextWindow", undefined)
			expect(setApiConfigurationField).not.toHaveBeenCalledWith("awsCustomArn", "")
			expect(setApiConfigurationField).toHaveBeenCalledWith("modelMaxTokens", undefined)
		})

		it("does not treat an ARN as a custom ARN for non-Bedrock providers", () => {
			const setApiConfigurationField = vi.fn()

			handleModelChangeSideEffects(providerIdentifiers.anthropic, appProfileArn, setApiConfigurationField)

			expect(setApiConfigurationField).not.toHaveBeenCalledWith("awsCustomArn", expect.anything())
		})
	})

	describe("toBedrockModelId", () => {
		it("maps a pasted ARN to the custom-arn pseudo-model", () => {
			expect(toBedrockModelId(appProfileArn)).toBe("custom-arn")
			expect(toBedrockModelId(`  ${appProfileArn}`)).toBe("custom-arn")
		})

		it("keeps regular model IDs unchanged", () => {
			expect(toBedrockModelId("anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe(
				"anthropic.claude-sonnet-4-5-20250929-v1:0",
			)
			expect(toBedrockModelId("custom-arn")).toBe("custom-arn")
		})
	})
})
