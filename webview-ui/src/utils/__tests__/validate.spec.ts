import {
	providerIdentifiers,
	type ProviderSettings,
	type OrganizationAllowList,
	type RouterModels,
} from "@roo-code/types"
import type { TFunction } from "i18next"

import {
	formatOpenAiExtraBodyValidationError,
	getModelValidationError,
	validateApiConfiguration,
	validateApiConfigurationExcludingModelErrors,
	validateBedrockArn,
} from "../validate"

// Returns translation keys with interpolated values appended.
const t = ((key: string, options?: Record<string, string>) => {
	if (options) {
		let result = key
		Object.entries(options).forEach(([k, v]) => {
			result += ` ${k}=${v}`
		})
		return result
	}
	return key
}) as unknown as TFunction

const ergoError = (customArn = false) =>
	`settings:validation.${customArn ? "bedrockErgoArnInference" : "bedrockErgoInference"} globalOption=settings:providers.awsGlobalInference crossRegionOption=settings:providers.awsCrossRegion`

describe.each([validateApiConfiguration, validateApiConfigurationExcludingModelErrors])(
	"Ergo validation through %s",
	(validate) => {
		it.each(
			["us-east-1", "eu-west-1", "us-gov-west-1"].flatMap((awsRegion) =>
				[undefined, false, true].flatMap((awsUseGlobalInference) =>
					[undefined, false, true].map((awsUseCrossRegionInference) => ({
						awsRegion,
						awsUseGlobalInference,
						awsUseCrossRegionInference,
					})),
				),
			),
		)("checks routing before Save for %j", (options) => {
			const expected =
				options.awsUseGlobalInference ||
				(options.awsUseCrossRegionInference && options.awsRegion === "us-east-1")
					? undefined
					: ergoError()
			expect(
				validate({ apiProvider: providerIdentifiers.bedrock, apiModelId: "amazon.ergo-1.0", ...options }, t),
			).toBe(expected)
		})
		it("treats a blank ARN as no ARN in the Ergo error", () => {
			expect(
				validate(
					{
						apiProvider: providerIdentifiers.bedrock,
						apiModelId: "amazon.ergo-1.0",
						awsRegion: "eu-west-1",
						awsCustomArn: "  ",
					},
					t,
				),
			).toBe(ergoError())
		})
		it.each(["global", "us"])("accepts an explicit %s profile ARN without toggles", (profile) => {
			expect(
				validate(
					{
						apiProvider: providerIdentifiers.bedrock,
						apiModelId: "amazon.ergo-1.0",
						awsRegion: "us-east-1",
						awsCustomArn: `arn:aws:bedrock:us-east-1:123456789012:inference-profile/${profile}.amazon.ergo-1.0`,
					},
					t,
				),
			).toBeUndefined()
		})
		it.each([false, true])("validates a foundation-model alias with Global=%s", (awsUseGlobalInference) => {
			expect(
				validate(
					{
						apiProvider: providerIdentifiers.bedrock,
						awsRegion: "eu-west-1",
						awsUseGlobalInference,
						awsCustomArn: "arn:aws:bedrock:eu-west-1::foundation-model/amazon.ergo-1.0",
					},
					t,
				),
			).toBe(awsUseGlobalInference ? undefined : ergoError(true))
		})
		it.each([
			["us-east-1", "eu-west-1", ergoError(true)],
			["eu-west-1", "us-east-1", undefined],
		])("uses selected region %s and ARN region %s", (awsRegion, arnRegion, expected) => {
			expect(
				validate(
					{
						apiProvider: providerIdentifiers.bedrock,
						apiModelId: "custom-arn",
						awsRegion,
						awsUseCrossRegionInference: true,
						awsCustomArn: `arn:aws:bedrock:${arnRegion}::foundation-model/amazon.ergo-1.0`,
					},
					t,
				),
			).toBe(expected)
		})

		it.each(["application-inference-profile", "prompt-router"])(
			"accepts an opaque %s ARN without toggles",
			(resource) => {
				expect(
					validate(
						{
							apiProvider: providerIdentifiers.bedrock,
							apiModelId: "custom-arn",
							awsRegion: "eu-west-1",
							awsCustomArn: `arn:aws:bedrock:eu-west-1:123456789012:${resource}/opaque`,
							awsCustomArnBaseModelId: "amazon.ergo-1.0",
							awsUseGlobalInference: false,
							awsUseCrossRegionInference: false,
						},
						t,
					),
				).toBeUndefined()
			},
		)

		it("keeps other Bedrock models valid without profile toggles", () => {
			expect(
				validate(
					{
						apiProvider: providerIdentifiers.bedrock,
						apiModelId: "amazon.nova-micro-v1:0",
						awsRegion: "us-east-1",
					},
					t,
				),
			).toBeUndefined()
		})
	},
)

describe("Model Validation Functions", () => {
	const mockRouterModels: RouterModels = {
		openrouter: {
			"valid-model": {
				maxTokens: 8192,
				contextWindow: 200000,
				supportsImages: true,
				supportsPromptCache: false,
				inputPrice: 3.0,
				outputPrice: 15.0,
			},
			"another-valid-model": {
				maxTokens: 4096,
				contextWindow: 100000,
				supportsImages: false,
				supportsPromptCache: false,
				inputPrice: 1.0,
				outputPrice: 5.0,
			},
		},
		requesty: {},
		unbound: {},
		litellm: {},
		ollama: {},
		lmstudio: {},
		"vercel-ai-gateway": {},
		"zoo-pass": {},
		poe: {},
		deepseek: {},
		"opencode-go": {},
		kenari: {},
		nanogpt: {},
		"zoo-gateway": {},
		"kimi-code": {},
		friendli: {},
		moonshot: {},
	}

	const allowAllOrganization: OrganizationAllowList = {
		allowAll: true,
		providers: {},
	}

	const restrictiveOrganization: OrganizationAllowList = {
		allowAll: false,
		providers: {
			openrouter: {
				allowAll: false,
				models: ["valid-model"],
			},
		},
	}

	describe("getModelValidationError", () => {
		it("returns undefined for valid OpenRouter model", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "valid-model",
			}

			const result = getModelValidationError(config, t, mockRouterModels, allowAllOrganization)
			expect(result).toBeUndefined()
		})

		it("returns error for invalid OpenRouter model", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "invalid-model",
			}

			const result = getModelValidationError(config, t, mockRouterModels, allowAllOrganization)
			expect(result).toContain("settings:validation.modelAvailability")
		})

		it("returns error for model not allowed by organization", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "another-valid-model",
			}

			const result = getModelValidationError(config, t, mockRouterModels, restrictiveOrganization)
			expect(result).toContain("model")
		})

		it("returns undefined for OpenAI models when no router models provided", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openai,
				openAiModelId: "gpt-4",
			}

			const result = getModelValidationError(config, t, undefined, allowAllOrganization)
			expect(result).toBeUndefined()
		})

		it.each([
			{
				name: "OpenAI Native",
				config: {
					apiProvider: providerIdentifiers.openaiNative,
					apiModelId: "blocked-model",
				} satisfies ProviderSettings,
			},
			{
				name: "OpenAI Compatible",
				config: {
					apiProvider: providerIdentifiers.openai,
					openAiModelId: "blocked-model",
				} satisfies ProviderSettings,
			},
			{
				name: "VS Code LM",
				config: {
					apiProvider: providerIdentifiers.vscodeLm,
					vsCodeLmModelSelector: { id: "blocked-model" },
				} satisfies ProviderSettings,
			},
		])("uses the provider-specific model field for $name organization validation", ({ config }) => {
			const organizationAllowList: OrganizationAllowList = {
				allowAll: false,
				providers: {
					[config.apiProvider!]: { allowAll: false, models: ["allowed-model"] },
				},
			}

			const result = getModelValidationError(config, t, undefined, organizationAllowList)

			expect(result).toContain("settings:validation.modelNotAllowed")
			expect(result).toContain("model=blocked-model")
		})

		it("handles empty model IDs gracefully", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "",
			}

			const result = getModelValidationError(config, t, mockRouterModels, allowAllOrganization)
			expect(result).toBe("settings:validation.modelId")
		})

		it("handles undefined model IDs gracefully", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				// openRouterModelId is undefined
			}

			const result = getModelValidationError(config, t, mockRouterModels, allowAllOrganization)
			expect(result).toBe("settings:validation.modelId")
		})
	})

	describe("validateApiConfiguration for GitHub Copilot", () => {
		const validate = (vsCodeLmModelSelector: ProviderSettings["vsCodeLmModelSelector"]) =>
			validateApiConfiguration({ apiProvider: providerIdentifiers.githubCopilot, vsCodeLmModelSelector }, t)

		it.each([
			["a model id", { vendor: "copilot", id: "gpt-x" }],
			["a model family", { vendor: "copilot", family: "gpt-x" }],
		])("accepts a selection that names %s", (_label, selector) => {
			expect(validate(selector)).toBeUndefined()
		})

		it.each([
			["no selection", undefined],
			["a selection from another vendor", { vendor: "other", id: "gpt-x" }],
			["a Copilot selection naming neither id nor family", { vendor: "copilot" }],
		])("requires a model for %s", (_label, selector) => {
			expect(validate(selector)).toBe("settings:validation.modelSelector")
		})
	})

	describe("validateApiConfigurationExcludingModelErrors", () => {
		it("returns undefined when configuration is valid", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "valid-key",
				openRouterModelId: "valid-model",
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBeUndefined()
		})

		it("returns error for missing API key", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "valid-model",
				// Missing openRouterApiKey
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBe("settings:validation.apiKey")
		})

		it("excludes model-specific errors", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "valid-key",
				openRouterModelId: "invalid-model", // This should be ignored
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBeUndefined() // Should not return model validation error
		})

		it("excludes model-specific organization errors", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "valid-key",
				openRouterModelId: "another-valid-model", // Not allowed by restrictive org
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				restrictiveOrganization,
			)
			expect(result).toBeUndefined() // Should exclude model-specific org errors
		})

		it("accepts a valid OpenAI-compatible Extra Body object", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://api.sailresearch.com/v1",
				openAiApiKey: "valid-key",
				openAiModelId: "zai-org/GLM-5.2-FP8",
				openAiExtraBody: JSON.stringify({ metadata: { completion_window: "balanced" } }),
			}

			expect(
				validateApiConfigurationExcludingModelErrors(config, t, mockRouterModels, allowAllOrganization),
			).toBeUndefined()
		})

		it.each([
			["not json", "settings:validation.openAiExtraBody.invalidJson"],
			["[]", "settings:validation.openAiExtraBody.objectRequired"],
			[JSON.stringify({ model: "override" }), "settings:validation.openAiExtraBody.reservedKeys keys=model"],
			[
				JSON.stringify({ response_format: { type: "json_object" } }),
				"settings:validation.openAiExtraBody.reservedKeys keys=response_format",
			],
		])("rejects invalid OpenAI-compatible Extra Body input", (openAiExtraBody, expectedError) => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://api.sailresearch.com/v1",
				openAiApiKey: "valid-key",
				openAiModelId: "zai-org/GLM-5.2-FP8",
				openAiExtraBody,
			}

			expect(
				validateApiConfigurationExcludingModelErrors(config, t, mockRouterModels, allowAllOrganization),
			).toBe(expectedError)
		})
	})

	describe("validateApiConfiguration OpenAI-compatible Extra Body validation", () => {
		const createConfig = (openAiExtraBody: string): ProviderSettings => ({
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "https://api.sailresearch.com/v1",
			openAiApiKey: "valid-key",
			openAiModelId: "zai-org/GLM-5.2-FP8",
			openAiExtraBody,
		})

		it("accepts a valid Extra Body object through both validation entry points", () => {
			const config = createConfig(JSON.stringify({ metadata: { completion_window: "balanced" } }))

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)).toBeUndefined()
			expect(
				validateApiConfigurationExcludingModelErrors(config, t, mockRouterModels, allowAllOrganization),
			).toBeUndefined()
		})

		it.each([
			["invalid JSON", "not json", "settings:validation.openAiExtraBody.invalidJson"],
			["non-object JSON", "[]", "settings:validation.openAiExtraBody.objectRequired"],
			[
				"a reserved request API key",
				JSON.stringify({ model: "override" }),
				"settings:validation.openAiExtraBody.reservedKeys keys=model",
			],
			[
				"a reserved security key",
				'{"constructor":{"prototype":{"polluted":true}}}',
				"settings:validation.openAiExtraBody.reservedKeys keys=constructor",
			],
			[
				"response_format",
				JSON.stringify({ response_format: { type: "json_object" } }),
				"settings:validation.openAiExtraBody.reservedKeys keys=response_format",
			],
		])("rejects %s with the localized error", (_name, openAiExtraBody, expectedError) => {
			const config = createConfig(openAiExtraBody)

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)).toBe(expectedError)
		})

		it("returns required-field errors before Extra Body errors", () => {
			const config = createConfig("not json")
			config.openAiBaseUrl = undefined

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)).toBe(
				"settings:validation.openAi fields=settings:providers.openAiBaseUrl, settings:providers.openAiModelId",
			)
		})

		it("accepts an OpenAI-compatible profile without an API key through both validation entry points", () => {
			const config = createConfig(JSON.stringify({ metadata: { completion_window: "balanced" } }))
			config.openAiApiKey = undefined

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)).toBeUndefined()
			expect(
				validateApiConfigurationExcludingModelErrors(config, t, mockRouterModels, allowAllOrganization),
			).toBeUndefined()
		})

		it("accepts an OpenAI-compatible profile with an empty API key", () => {
			const config = createConfig(JSON.stringify({ metadata: { completion_window: "balanced" } }))
			config.openAiApiKey = ""

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)).toBeUndefined()
		})

		it("still requires the base URL for an OpenAI-compatible profile without a key", () => {
			const config = createConfig(JSON.stringify({ metadata: { completion_window: "balanced" } }))
			config.openAiApiKey = undefined
			config.openAiBaseUrl = undefined

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)).toBe(
				"settings:validation.openAi fields=settings:providers.openAiBaseUrl, settings:providers.openAiModelId",
			)
		})

		it("rejects a whitespace-only base URL for an OpenAI-compatible profile", () => {
			const config = createConfig(JSON.stringify({ metadata: { completion_window: "balanced" } }))
			config.openAiBaseUrl = "   "

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)).toBe(
				"settings:validation.openAi fields=settings:providers.openAiBaseUrl, settings:providers.openAiModelId",
			)
		})

		it("rejects a whitespace-only model ID for an OpenAI-compatible profile", () => {
			const config = createConfig(JSON.stringify({ metadata: { completion_window: "balanced" } }))
			config.openAiModelId = "   "

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)).toBe(
				"settings:validation.openAi fields=settings:providers.openAiBaseUrl, settings:providers.openAiModelId",
			)
		})

		it("still requires the model ID for an OpenAI-compatible profile without a key", () => {
			const config = createConfig(JSON.stringify({ metadata: { completion_window: "balanced" } }))
			config.openAiApiKey = undefined
			config.openAiModelId = undefined

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)).toBe(
				"settings:validation.openAi fields=settings:providers.openAiBaseUrl, settings:providers.openAiModelId",
			)
		})

		it("formats a reserved-key result without a key list", () => {
			const t = vi.fn((_key, options) => options?.keys ?? "missing")

			expect(formatOpenAiExtraBodyValidationError({ success: false, reason: "reservedKeys", data: {} }, t)).toBe(
				"",
			)
			expect(t).toHaveBeenCalledWith("settings:validation.openAiExtraBody.reservedKeys", { keys: "" })
		})

		it("separates multiple reserved keys in the validation message", () => {
			const t = vi.fn((_key, options) => options?.keys ?? "missing")

			expect(
				formatOpenAiExtraBodyValidationError(
					{ success: false, reason: "reservedKeys", data: {}, reservedKeys: ["model", "stream"] },
					t,
				),
			).toBe("model, stream")
		})

		it("ignores Extra Body fields for non-OpenAI-compatible providers", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.openrouter,
				openRouterApiKey: "valid-key",
				openRouterModelId: "valid-model",
				openAiExtraBody: "not json",
			}

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)).toBeUndefined()
		})
	})

	describe("Opencode Go validation", () => {
		it("returns an apiKey error when the Opencode Go API key is missing", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.opencodeGo,
				opencodeGoModelId: "glm-5.1",
				// Missing opencodeGoApiKey
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBe("settings:validation.apiKey")
		})

		it("returns undefined for a valid Opencode Go configuration", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.opencodeGo,
				opencodeGoApiKey: "valid-key",
				opencodeGoModelId: "glm-5.1",
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBeUndefined()
		})

		it("returns a modelId error when no Opencode Go model id is set", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.opencodeGo,
				opencodeGoApiKey: "valid-key",
				// Missing opencodeGoModelId
			}

			const result = getModelValidationError(config, t, mockRouterModels, allowAllOrganization)
			expect(result).toBe("settings:validation.modelId")
		})
	})
	describe("Kenari validation", () => {
		it("returns an apiKey error when the Kenari API key is missing", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.kenari,
				kenariModelId: "glm-5.1",
				// Missing kenariApiKey
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBe("settings:validation.apiKey")
		})

		it("returns undefined for a valid Kenari configuration", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.kenari,
				kenariApiKey: "valid-key",
				kenariModelId: "glm-5.1",
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBeUndefined()
		})

		it("returns a modelId error when no Kenari model id is set", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.kenari,
				kenariApiKey: "valid-key",
				// Missing kenariModelId
			}

			const result = getModelValidationError(config, t, mockRouterModels, allowAllOrganization)
			expect(result).toBe("settings:validation.modelId")
		})
	})

	describe("Xiaomi MiMo validation", () => {
		it("returns an apiKey error when the MiMo API key is missing (welcome-view entry point)", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.mimo,
				apiModelId: "mimo-v2.5-pro",
				// Missing mimoApiKey
			}

			const result = validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)
			expect(result).toBe("settings:validation.apiKey")
		})

		it("returns an apiKey error when the MiMo API key is missing (settings form entry point)", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.mimo,
				apiModelId: "mimo-v2.5-pro",
				// Missing mimoApiKey
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBe("settings:validation.apiKey")
		})

		const mimoEntryPoints: [string, typeof validateApiConfiguration][] = [
			["welcome-view entry point", validateApiConfiguration],
			["settings form entry point", validateApiConfigurationExcludingModelErrors],
		]

		it.each(mimoEntryPoints)("returns an apiKey error for an empty MiMo API key (%s)", (_entryPoint, validate) => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.mimo,
				mimoApiKey: "",
				apiModelId: "mimo-v2.5-pro",
			}

			expect(validate(config, t, mockRouterModels, allowAllOrganization)).toBe("settings:validation.apiKey")
		})

		it("returns undefined for a valid MiMo configuration", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.mimo,
				mimoApiKey: "valid-key",
				apiModelId: "mimo-v2.5-pro",
			}

			const result = validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization)
			expect(result).toBeUndefined()
		})

		it("returns undefined for a valid MiMo configuration (settings form entry point)", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.mimo,
				mimoApiKey: "valid-key",
				apiModelId: "mimo-v2.5-pro",
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBeUndefined()
		})
	})

	describe("NanoGPT validation", () => {
		it("returns an apiKey error when the NanoGPT API key is missing", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.nanogpt,
				nanoGptModelId: "openai/model",
			}

			expect(validateApiConfiguration(config, t, mockRouterModels)).toBe("settings:validation.apiKey")
		})

		it("returns a modelId error when the NanoGPT model is missing", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.nanogpt,
				nanoGptApiKey: "valid-key",
			}

			expect(validateApiConfiguration(config, t, mockRouterModels)).toBe("settings:validation.modelId")
		})

		it("accepts a NanoGPT API key and selected model", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.nanogpt,
				nanoGptApiKey: "valid-key",
				nanoGptModelId: "openai/model",
			}

			expect(validateApiConfiguration(config, t, mockRouterModels)).toBeUndefined()
		})
	})

	describe("Friendli validation", () => {
		it("returns an apiKey error when the Friendli API key is missing", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.friendli,
				apiModelId: "zai-org/GLM-5.2",
				// Missing friendliApiKey
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBe("settings:validation.apiKey")
		})

		it("returns undefined for a valid Friendli configuration", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.friendli,
				friendliApiKey: "valid-key",
				apiModelId: "zai-org/GLM-5.2",
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBeUndefined()
		})

		// The live catalog is authoritative: a static-only ID it no longer serves is flagged,
		// while an empty catalog (failed fetch) keeps the static fallback valid.
		it.each([
			{
				label: "a loaded catalog without the ID",
				catalog: { "zai-org/GLM-5.2": {}, "zai-org/GLM-5.1": {} },
				flagged: true,
			},
			{ label: "an empty catalog", catalog: {}, flagged: false },
		])("handles a static-only Friendli ID with $label", ({ catalog, flagged }) => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.friendli,
				apiModelId: "deepseek-ai/DeepSeek-V3.2",
			}
			const routerModels = { ...mockRouterModels, friendli: catalog } as RouterModels

			const result = getModelValidationError(config, t, routerModels, allowAllOrganization)
			expect(result?.startsWith("settings:validation.modelAvailability") ?? false).toBe(flagged)
		})
	})

	describe("Zoo Gateway validation", () => {
		describe("validateApiConfiguration (welcome-view entry point)", () => {
			it("returns a sign-in error when neither profile token nor Zoo auth is present", () => {
				const config: ProviderSettings = {
					apiProvider: providerIdentifiers.zooGateway,
					zooGatewayModelId: "anthropic/claude-sonnet-4",
				}

				const result = validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization, false)
				expect(result).toBe("settings:validation.zooGatewaySignIn")
			})

			it("returns undefined when Zoo Code auth is active without a profile token", () => {
				const config: ProviderSettings = {
					apiProvider: providerIdentifiers.zooGateway,
					zooGatewayModelId: "anthropic/claude-sonnet-4",
				}

				const result = validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization, true)
				expect(result).toBeUndefined()
			})

			it("returns undefined when a profile session token is set", () => {
				const config: ProviderSettings = {
					apiProvider: providerIdentifiers.zooGateway,
					zooGatewayModelId: "anthropic/claude-sonnet-4",
					zooSessionToken: "zoo_ext_test_token",
				}

				const result = validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization, false)
				expect(result).toBeUndefined()
			})
		})

		describe("validateApiConfigurationExcludingModelErrors (settings form)", () => {
			// The settings form short-circuits zoo-gateway and renders the sign-in
			// error inline in `ZooGateway.tsx`, so this entry point must never
			// surface a zoo-gateway-specific error regardless of auth state.
			it("returns undefined for zoo-gateway when unauthenticated and no token", () => {
				const config: ProviderSettings = {
					apiProvider: providerIdentifiers.zooGateway,
					zooGatewayModelId: "anthropic/claude-sonnet-4",
				}

				const result = validateApiConfigurationExcludingModelErrors(
					config,
					t,
					mockRouterModels,
					allowAllOrganization,
				)
				expect(result).toBeUndefined()
			})

			it("returns undefined for zoo-gateway when a profile token is set", () => {
				const config: ProviderSettings = {
					apiProvider: providerIdentifiers.zooGateway,
					zooGatewayModelId: "anthropic/claude-sonnet-4",
					zooSessionToken: "zoo_ext_test_token",
				}

				const result = validateApiConfigurationExcludingModelErrors(
					config,
					t,
					mockRouterModels,
					allowAllOrganization,
				)
				expect(result).toBeUndefined()
			})

			it("surfaces PROVIDER_NOT_ALLOWED for zoo-gateway when organization disallows it", () => {
				const orgWithoutZooGateway: OrganizationAllowList = {
					allowAll: false,
					providers: {
						openrouter: { allowAll: true },
					},
				}

				const config: ProviderSettings = {
					apiProvider: providerIdentifiers.zooGateway,
					zooGatewayModelId: "anthropic/claude-sonnet-4",
				}

				const result = validateApiConfigurationExcludingModelErrors(
					config,
					t,
					mockRouterModels,
					orgWithoutZooGateway,
				)
				expect(result).toContain("settings:validation.providerNotAllowed")
			})
		})
	})

	describe("Zoo Pass validation", () => {
		it("requires Zoo Code authentication", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.zooPass,
				zooPassModelId: "anthropic/claude-sonnet-4",
			}

			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization, false)).toBe(
				"settings:validation.zooPassSignIn",
			)
			expect(validateApiConfiguration(config, t, mockRouterModels, allowAllOrganization, true)).toBeUndefined()
		})
	})

	describe("Kimi Code validation", () => {
		it("returns undefined when using OAuth auth method", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.kimiCode,
				kimiCodeAuthMethod: "oauth",
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBeUndefined()
		})

		it("returns undefined when auth method is not specified (defaults to OAuth)", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.kimiCode,
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBeUndefined()
		})

		it("returns apiKey error when using api-key auth method without key", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.kimiCode,
				kimiCodeAuthMethod: "api-key",
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBe("settings:validation.apiKey")
		})

		it("returns undefined when using api-key auth method with key", () => {
			const config: ProviderSettings = {
				apiProvider: providerIdentifiers.kimiCode,
				kimiCodeAuthMethod: "api-key",
				kimiCodeApiKey: "valid-key",
			}

			const result = validateApiConfigurationExcludingModelErrors(
				config,
				t,
				mockRouterModels,
				allowAllOrganization,
			)
			expect(result).toBeUndefined()
		})
	})
})

describe("validateBedrockArn", () => {
	describe("always returns isValid: true (no strict format validation)", () => {
		it("accepts standard AWS Bedrock ARNs", () => {
			const result = validateBedrockArn(
				"arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-3-5-sonnet-v2",
				t,
			)
			expect(result.isValid).toBe(true)
			expect(result.arnRegion).toBe("us-west-2")
			expect(result.errorMessage).toBeUndefined()
		})

		it("reads the region of an ARN with spaces around it", () => {
			const result = validateBedrockArn(
				" arn:aws:bedrock:us-west-2:123456789012:inference-profile/us.anthropic.claude-3-5-sonnet-v2 ",
				t,
				"eu-west-1",
			)
			expect(result.arnRegion).toBe("us-west-2")
			expect(result.errorMessage).toBeDefined()
		})

		it("accepts AWS GovCloud ARNs", () => {
			const result = validateBedrockArn(
				"arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:inference-profile/model",
				t,
			)
			expect(result.isValid).toBe(true)
			expect(result.arnRegion).toBe("us-gov-west-1")
			expect(result.errorMessage).toBeUndefined()
		})

		it("accepts AWS China ARNs", () => {
			const result = validateBedrockArn("arn:aws-cn:bedrock:cn-north-1:123456789012:inference-profile/model", t)
			expect(result.isValid).toBe(true)
			expect(result.arnRegion).toBe("cn-north-1")
			expect(result.errorMessage).toBeUndefined()
		})

		it("accepts SageMaker ARNs", () => {
			const result = validateBedrockArn("arn:aws:sagemaker:us-east-1:123456789012:endpoint/my-endpoint", t)
			expect(result.isValid).toBe(true)
			expect(result.arnRegion).toBe("us-east-1")
			expect(result.errorMessage).toBeUndefined()
		})

		it("accepts non-standard ARN formats without validation errors", () => {
			// Users are advanced - trust their input
			const result = validateBedrockArn("arn:custom:service:region:account:resource", t)
			expect(result.isValid).toBe(true)
			expect(result.arnRegion).toBe("region")
			expect(result.errorMessage).toBeUndefined()
		})

		it("accepts completely custom ARN strings", () => {
			// Even unusual formats should be accepted
			const result = validateBedrockArn("some-custom-arn-format", t)
			expect(result.isValid).toBe(true)
			// May not be able to extract region from non-standard format
			expect(result.errorMessage).toBeUndefined()
		})
	})

	describe("region mismatch warnings", () => {
		it("shows warning when ARN region differs from provided region", () => {
			const result = validateBedrockArn(
				"arn:aws:bedrock:us-west-2:123456789012:inference-profile/model",
				t,
				"us-east-1",
			)
			expect(result.isValid).toBe(true) // Still valid, just a warning
			expect(result.arnRegion).toBe("us-west-2")
			expect(result.errorMessage).toBeDefined()
			expect(result.errorMessage).toContain("us-west-2")
		})

		it("shows no warning when ARN region matches provided region", () => {
			const result = validateBedrockArn(
				"arn:aws:bedrock:us-west-2:123456789012:inference-profile/model",
				t,
				"us-west-2",
			)
			expect(result.isValid).toBe(true)
			expect(result.arnRegion).toBe("us-west-2")
			expect(result.errorMessage).toBeUndefined()
		})

		it("shows no warning when no region is provided to check against", () => {
			const result = validateBedrockArn("arn:aws:bedrock:us-west-2:123456789012:inference-profile/model", t)
			expect(result.isValid).toBe(true)
			expect(result.arnRegion).toBe("us-west-2")
			expect(result.errorMessage).toBeUndefined()
		})

		it("shows no warning when region cannot be extracted from ARN", () => {
			const result = validateBedrockArn("non-arn-format", t, "us-east-1")
			expect(result.isValid).toBe(true)
			expect(result.arnRegion).toBeUndefined()
			expect(result.errorMessage).toBeUndefined()
		})
	})
})
