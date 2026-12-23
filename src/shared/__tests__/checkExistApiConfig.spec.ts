// npx vitest run src/shared/__tests__/checkExistApiConfig.spec.ts

import {
	providerIdentifiers,
	retiredProviderIdentifiers,
	isSecretStateKey,
	type ProviderSettings,
} from "@roo-code/types"

import { checkExistKey } from "../checkExistApiConfig"

describe("checkExistKey", () => {
	it("should return false for undefined config", () => {
		expect(checkExistKey(undefined)).toBe(false)
	})

	it("should return false for empty config", () => {
		const config: ProviderSettings = {}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return true when one key is defined", () => {
		const config: ProviderSettings = {
			apiKey: "test-key",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return true when multiple keys are defined", () => {
		const config: ProviderSettings = {
			apiKey: "test-key",
			openRouterApiKey: "openrouter-key",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return true when only non-key fields are undefined", () => {
		const config: ProviderSettings = {
			apiKey: "test-key",
			apiProvider: undefined,
			anthropicBaseUrl: undefined,
			modelMaxThinkingTokens: undefined,
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return false when all key fields are undefined", () => {
		const config: ProviderSettings = {
			apiKey: undefined,
			openRouterApiKey: undefined,
			awsRegion: undefined,
			vertexProjectId: undefined,
			openAiApiKey: undefined,
			ollamaModelId: undefined,
			lmStudioModelId: undefined,
			geminiApiKey: undefined,
			openAiNativeApiKey: undefined,
			deepSeekApiKey: undefined,
			moonshotApiKey: undefined,
			mistralApiKey: undefined,
			vsCodeLmModelSelector: undefined,
			requestyApiKey: undefined,
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return true for fake-ai provider without API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.fakeAi,
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("recognizes keyless providers through their canonical identifiers", () => {
		expect(checkExistKey({ apiProvider: providerIdentifiers.fakeAi })).toBe(true)
	})

	it("should return true for openai-codex provider without API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.openaiCodex,
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return true for qwen-code provider without API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.qwenCode,
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return false for roo provider without API key", () => {
		const config: ProviderSettings = {
			apiProvider: retiredProviderIdentifiers.roo,
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return true for kimi-code provider with OAuth auth method", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.kimiCode,
			kimiCodeAuthMethod: "oauth",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("recognizes OAuth authentication through the canonical Kimi Code identifier", () => {
		expect(checkExistKey({ apiProvider: providerIdentifiers.kimiCode, kimiCodeAuthMethod: "oauth" })).toBe(true)
	})

	it("should return true for kimi-code provider without auth method (defaults to OAuth)", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.kimiCode,
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return true for kimi-code provider with api-key auth and key present", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.kimiCode,
			kimiCodeAuthMethod: "api-key",
			kimiCodeApiKey: "test-key",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return false for kimi-code provider with api-key auth but no key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.kimiCode,
			kimiCodeAuthMethod: "api-key",
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return false for zoo-gateway without session token or auth", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.zooGateway,
			zooGatewayModelId: "alibaba/qwen-3.6-max-preview",
		}
		expect(checkExistKey(config)).toBe(false)
		expect(checkExistKey(config, false)).toBe(false)
	})

	it("recognizes session authentication through the canonical Zoo Gateway identifier", () => {
		expect(checkExistKey({ apiProvider: providerIdentifiers.zooGateway }, true)).toBe(true)
	})

	it("should return true for zoo-gateway when profile has zooSessionToken", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.zooGateway,
			zooSessionToken: "zoo_ext_test_token",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return true for zoo-gateway when Zoo Code session auth is active", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.zooGateway,
			zooGatewayModelId: "alibaba/qwen-3.6-max-preview",
		}
		expect(checkExistKey(config, true)).toBe(true)
	})

	it("uses Zoo Code session authentication for Zoo Pass", () => {
		expect(
			checkExistKey({ apiProvider: providerIdentifiers.zooPass, zooPassModelId: "anthropic/claude-sonnet-4" }),
		).toBe(false)
		expect(
			checkExistKey(
				{
					apiProvider: providerIdentifiers.zooPass,
					zooPassModelId: "anthropic/claude-sonnet-4",
					zooSessionToken: "zoo_ext_test_token",
				},
				false,
			),
		).toBe(true)
		expect(
			checkExistKey(
				{ apiProvider: providerIdentifiers.zooPass, zooPassModelId: "anthropic/claude-sonnet-4" },
				true,
			),
		).toBe(true)
	})

	it("should ignore zooCodeIsAuthenticated for non-zoo-gateway providers", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.openrouter,
		}
		expect(checkExistKey(config, true)).toBe(false)
	})

	it("should return true for a xiaomi mimo profile with its API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.mimo,
			mimoApiKey: "mimo-ext-test-key",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return false for a xiaomi mimo profile without its API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.mimo,
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return false for a xiaomi mimo profile with an undefined API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.mimo,
			mimoApiKey: undefined,
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return true for an openai-compatible profile with a base URL and model but no API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "http://localhost:11434/v1",
			openAiModelId: "llama3.1",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return true for an openai-compatible profile with an empty API key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "http://localhost:11434/v1",
			openAiApiKey: "",
			openAiModelId: "llama3.1",
		}
		expect(checkExistKey(config)).toBe(true)
	})

	it("should return false for an openai-compatible profile with a whitespace-only API key and no base URL or model", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
			openAiApiKey: "   ",
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return false for an openai-compatible profile with neither key nor base URL nor model", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return false for an openai-compatible profile with a base URL but no model and no key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "http://localhost:11434/v1",
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return false for an openai-compatible profile with a model ID but no base URL and no key", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
			openAiModelId: "llama3.1",
		}
		expect(checkExistKey(config)).toBe(false)
	})

	it("should return false for a blank openai base URL with no key and no model", () => {
		const config: ProviderSettings = {
			apiProvider: providerIdentifiers.openai,
			openAiBaseUrl: "",
			openAiApiKey: "",
			openAiModelId: "",
		}
		expect(checkExistKey(config)).toBe(false)
	})

	// Property sweep over every provider whose settings UI binds a dedicated
	// API key field: the gate must count a profile with only that key as
	// configured, and the key must be a secret-state key. Mirrors the
	// ProviderSecretGate.tla invariants ConfiguredKeyPassesGate and
	// BoundKeyIsSecret (docs/architecture/tla/ProviderSecretGate.tla).
	const keyBoundProviders: [ProviderSettings["apiProvider"], keyof ProviderSettings][] = [
		[providerIdentifiers.anthropic, "apiKey"],
		[providerIdentifiers.openrouter, "openRouterApiKey"],
		[providerIdentifiers.openai, "openAiApiKey"],
		[providerIdentifiers.requesty, "requestyApiKey"],
		[providerIdentifiers.unbound, "unboundApiKey"],
		[providerIdentifiers.litellm, "litellmApiKey"],
		[providerIdentifiers.gemini, "geminiApiKey"],
		[providerIdentifiers.openaiNative, "openAiNativeApiKey"],
		[providerIdentifiers.mistral, "mistralApiKey"],
		[providerIdentifiers.deepseek, "deepSeekApiKey"],
		[providerIdentifiers.moonshot, "moonshotApiKey"],
		[providerIdentifiers.xai, "xaiApiKey"],
		[providerIdentifiers.sambanova, "sambaNovaApiKey"],
		[providerIdentifiers.zai, "zaiApiKey"],
		[providerIdentifiers.fireworks, "fireworksApiKey"],
		[providerIdentifiers.friendli, "friendliApiKey"],
		[providerIdentifiers.vercelAiGateway, "vercelAiGatewayApiKey"],
		[providerIdentifiers.opencodeGo, "opencodeGoApiKey"],
		[providerIdentifiers.kenari, "kenariApiKey"],
		[providerIdentifiers.nanogpt, "nanoGptApiKey"],
		[providerIdentifiers.baseten, "basetenApiKey"],
		[providerIdentifiers.minimax, "minimaxApiKey"],
		[providerIdentifiers.kimiCode, "kimiCodeApiKey"],
		[providerIdentifiers.mimo, "mimoApiKey"],
	]

	it.each(keyBoundProviders)(
		"counts a %s profile with only its bound key %s as configured",
		(identifier, fieldName) => {
			const config: ProviderSettings = { apiProvider: identifier }
			// The table names the bound field, so the key is assigned without a cast.
			Object.assign(config, { [fieldName]: "test-key" })

			expect(checkExistKey(config)).toBe(true)
			expect(isSecretStateKey(fieldName)).toBe(true)
		},
	)
})
