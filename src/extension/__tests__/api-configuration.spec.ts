import { describe, expect, it, vi } from "vitest"
import type * as vscode from "vscode"

import { providerIdentifiers, type RooCodeSettings } from "@roo-code/types"

import { API } from "../api"
import type { ClineProvider } from "../../core/webview/ClineProvider"
import { makeClineProviderFactory } from "../../test-utils/provider"

vi.mock("@roo-code/ipc", () => ({
	IpcServer: class {},
}))

describe("API - configuration", () => {
	it("persists every supplied mode API config mapping", async () => {
		const setValues = vi.fn().mockResolvedValue(undefined)
		const saveConfig = vi.fn().mockResolvedValue("default-id")
		const setModeConfig = vi.fn().mockResolvedValue(undefined)
		const postStateToWebview = vi.fn().mockResolvedValue(undefined)
		const getProfile = vi.fn().mockRejectedValue(new Error("profile not found"))
		const getModeConfigId = vi.fn().mockResolvedValue(undefined)
		const provider = {
			context: {},
			on: vi.fn(),
			getValue: vi.fn(),
			setValues,
			log: vi.fn(),
			contextProxy: { setValues },
			providerSettingsManager: { saveConfig, getProfile, getModeConfigId },
			// #2110 moved the forward mode-profile write onto the provider so this window's
			// local mode choice is updated too; the double follows that surface, including the two
			// seams the compensation path uses to rewind this window's mapping.
			getLocalModeConfigId: vi.fn(),
			restoreLocalModeConfig: vi.fn(),
			setModeConfig,
			postStateToWebview,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({
			currentApiConfigName: "default",
			modeApiConfigs: { code: "code-config", architect: "architect-config" },
		})

		expect(saveConfig).toHaveBeenCalledWith("default", expect.objectContaining({ currentApiConfigName: "default" }))
		expect(setValues).toHaveBeenCalledWith(
			expect.objectContaining({
				currentApiConfigName: "default",
				modeApiConfigs: expect.anything(),
			}),
		)
		expect(setModeConfig).toHaveBeenCalledTimes(2)
		expect(setModeConfig).toHaveBeenCalledWith("code", "code-config")
		expect(setModeConfig).toHaveBeenCalledWith("architect", "architect-config")
		expect(postStateToWebview).toHaveBeenCalledOnce()
	})

	it("does not persist mode mappings when none are supplied", async () => {
		const setValues = vi.fn().mockResolvedValue(undefined)
		const saveConfig = vi.fn().mockResolvedValue("default-id")
		const setModeConfig = vi.fn().mockResolvedValue(undefined)
		const postStateToWebview = vi.fn().mockResolvedValue(undefined)
		const getProfile = vi.fn().mockRejectedValue(new Error("profile not found"))
		const getModeConfigId = vi.fn().mockResolvedValue(undefined)
		const provider = {
			context: {},
			on: vi.fn(),
			getValue: vi.fn(),
			setValues,
			log: vi.fn(),
			contextProxy: { setValues },
			providerSettingsManager: { saveConfig, getProfile, getModeConfigId },
			// #2110 moved the forward mode-profile write onto the provider so this window's
			// local mode choice is updated too; the double follows that surface, including the two
			// seams the compensation path uses to rewind this window's mapping.
			getLocalModeConfigId: vi.fn(),
			restoreLocalModeConfig: vi.fn(),
			setModeConfig,
			postStateToWebview,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		await api.setConfiguration({ currentApiConfigName: "default" })

		expect(setModeConfig).not.toHaveBeenCalled()
		expect(postStateToWebview).toHaveBeenCalledOnce()
	})

	it("flattens the nested view-local apiConfiguration and strips its secrets", () => {
		const getValues = vi.fn().mockReturnValue({
			mode: "architect",
			currentApiConfigName: "view-profile",
			apiConfiguration: {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4o",
				apiKey: "nested-secret-key",
				openRouterApiKey: "nested-openrouter-secret",
			},
		})
		// Structural double: API.getConfiguration() only reads sidebarProvider.getValues()
		// from the provider; the double assertion adapts this minimal shape to the
		// constructor's ClineProvider parameter (same pattern as the tests above).
		const provider = {
			context: {},
			on: vi.fn(),
			getValues,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		const configuration = api.getConfiguration()

		expect(getValues).toHaveBeenCalledOnce()
		expect(configuration.mode).toBe("architect")
		expect(configuration.currentApiConfigName).toBe("view-profile")
		expect(configuration.apiProvider).toBe(providerIdentifiers.openrouter)
		expect(configuration.openRouterModelId).toBe("openai/gpt-4o")
		expect(configuration).not.toHaveProperty("apiConfiguration")
		expect(configuration).not.toHaveProperty("apiKey")
		expect(configuration).not.toHaveProperty("openRouterApiKey")
	})

	it("strips legacy retired-provider credential fields from the flattened surface", () => {
		const getValues = vi.fn().mockReturnValue({
			mode: "code",
			currentApiConfigName: "retired-view-profile",
			apiConfiguration: {
				apiProvider: providerIdentifiers.anthropic,
				groqApiKey: "legacy-groq-secret",
				huggingFaceSecurityToken: "legacy-hf-secret",
				openRouterModelId: "openai/gpt-4o",
			},
		})
		// Structural double: API.getConfiguration() only reads sidebarProvider.getValues()
		// from the provider; the double assertion adapts this minimal shape to the
		// constructor's ClineProvider parameter (same pattern as the tests above).
		const provider = {
			context: {},
			on: vi.fn(),
			getValues,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		const configuration = api.getConfiguration()

		// Retired providers keep their legacy fields through passthrough; the
		// credential-shaped names must not reach the public API.
		expect(configuration).not.toHaveProperty("groqApiKey")
		expect(configuration).not.toHaveProperty("huggingFaceSecurityToken")
		expect(configuration.openRouterModelId).toBe("openai/gpt-4o")
	})
	it("drops shared flat provider settings when a view-local profile is present", () => {
		const getValues = vi.fn().mockReturnValue({
			mode: "code",
			currentApiConfigName: "view-profile",
			// Flat provider keys belonging to whichever profile owns the shared store.
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-sonnet-4-5",
			anthropicBaseUrl: "https://shared.example/v1",
			// A non-provider shared setting: must survive the strip.
			customInstructions: "keep me",
			apiConfiguration: {
				apiProvider: providerIdentifiers.openrouter,
				openRouterModelId: "openai/gpt-4o",
			},
		})
		// Structural double: API.getConfiguration() only reads sidebarProvider.getValues()
		// from the provider; the double assertion adapts this minimal shape to the
		// constructor's ClineProvider parameter (same pattern as the tests above).
		const provider = {
			context: {},
			on: vi.fn(),
			getValues,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		const configuration = api.getConfiguration()

		// The view-local snapshot wins outright; the shared store's provider keys
		// the profile never defined must not leak through.
		expect(configuration.apiProvider).toBe(providerIdentifiers.openrouter)
		expect(configuration.apiModelId).toBeUndefined()
		expect(configuration.anthropicBaseUrl).toBeUndefined()
		expect(configuration.openRouterModelId).toBe("openai/gpt-4o")
		expect(configuration.customInstructions).toBe("keep me")
		expect(configuration.mode).toBe("code")
		expect(configuration.currentApiConfigName).toBe("view-profile")
	})

	it("falls back to the shared provider when a view-local profile pins none", () => {
		const getValues = vi.fn().mockReturnValue({
			mode: "code",
			currentApiConfigName: "view-profile",
			// The shared store's provider selection: a legacy/partial pinned
			// profile carries no apiProvider, and getState() falls back to this.
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-sonnet-4-5",
			anthropicBaseUrl: "https://shared.example/v1",
			apiConfiguration: {
				apiModelId: "gpt-4o",
			},
		})
		// Structural double: API.getConfiguration() only reads sidebarProvider.getValues()
		// from the provider; the double assertion adapts this minimal shape to the
		// constructor's ClineProvider parameter (same pattern as the tests above).
		const provider = {
			context: {},
			on: vi.fn(),
			getValues,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		const configuration = api.getConfiguration()

		// The shared provider survives as the fallback (matching getState()),
		// while every other shared provider-setting key stays stripped.
		expect(configuration.apiProvider).toBe(providerIdentifiers.anthropic)
		expect(configuration.apiModelId).toBe("gpt-4o")
		expect(configuration.anthropicBaseUrl).toBeUndefined()
	})

	it("falls back to the shared provider when a view-local profile sets apiProvider to undefined", () => {
		const getValues = vi.fn().mockReturnValue({
			mode: "code",
			currentApiConfigName: "view-profile",
			apiProvider: providerIdentifiers.anthropic,
			// Explicit undefined in the nested profile: the flatten spread must not
			// let it clobber the retained shared fallback (getState() uses ??).
			apiConfiguration: {
				apiProvider: undefined,
				apiModelId: "gpt-4o",
			},
		})
		// Structural double: API.getConfiguration() only reads sidebarProvider.getValues()
		// from the provider; the double assertion adapts this minimal shape to the
		// constructor's ClineProvider parameter (same pattern as the tests above).
		const provider = {
			context: {},
			on: vi.fn(),
			getValues,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		const configuration = api.getConfiguration()

		expect(configuration.apiProvider).toBe(providerIdentifiers.anthropic)
		expect(configuration.apiModelId).toBe("gpt-4o")
	})

	it("omits credential-bearing keys that SECRET_STATE_KEYS does not name", () => {
		const getValues = vi.fn().mockReturnValue({
			mode: "code",
			currentApiConfigName: "view-profile",
			apiConfiguration: {
				apiProvider: providerIdentifiers.openai,
				apiKey: "sk-secret",
				openAiHeaders: { Authorization: "Bearer header-token" },
				vertexJsonCredentials: JSON.stringify({ token: "svc" }),
				vertexKeyFile: "C:/secrets/vertex.json",
				zooSessionToken: "zoo-session-token",
				mimoApiKey: "mimo-key",
				poeApiKey: "poe-key",
				qwenCodeOauthPath: "C:/secrets/qwen-oauth.json",
				geminiCliOAuthPath: "C:/secrets/gemini-oauth.json",
				modelTemperature: 0.5,
			},
		})
		// Structural double: API.getConfiguration() only reads sidebarProvider.getValues()
		// from the provider; the double assertion adapts this minimal shape to the
		// constructor's ClineProvider parameter (same pattern as the tests above).
		const provider = {
			context: {},
			on: vi.fn(),
			getValues,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		const configuration = api.getConfiguration()

		expect(configuration.apiKey).toBeUndefined()
		expect(configuration.openAiHeaders).toBeUndefined()
		expect(configuration.vertexJsonCredentials).toBeUndefined()
		expect(configuration.vertexKeyFile).toBeUndefined()
		expect(configuration.zooSessionToken).toBeUndefined()
		expect(configuration.mimoApiKey).toBeUndefined()
		expect(configuration.poeApiKey).toBeUndefined()
		expect(configuration.qwenCodeOauthPath).toBeUndefined()
		// The upstream refactor retired the Gemini CLI provider, so its credential path is no
		// longer a key of the settings type. The flattened surface must still not carry it, which
		// is a claim about the object's keys rather than a typed property.
		expect(Object.hasOwn(configuration, "geminiCliOAuthPath")).toBe(false)
		expect(configuration.modelTemperature).toBe(0.5)
		expect(configuration.apiProvider).toBe(providerIdentifiers.openai)
	})

	it("keeps shared flat provider settings when no view-local profile is present", () => {
		const getValues = vi.fn().mockReturnValue({
			mode: "code",
			currentApiConfigName: "shared-profile",
			apiProvider: providerIdentifiers.anthropic,
			apiModelId: "claude-sonnet-4-5",
		})
		// Structural double: same pattern as the tests above.
		const provider = {
			context: {},
			on: vi.fn(),
			getValues,
		} as unknown as ClineProvider
		const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
		const api = new API(outputChannel, provider, makeClineProviderFactory())

		const configuration = api.getConfiguration()

		expect(configuration.apiProvider).toBe(providerIdentifiers.anthropic)
		expect(configuration.apiModelId).toBe("claude-sonnet-4-5")
	})

	describe("the display settings", () => {
		const setup = () => {
			const setValues = vi.fn().mockResolvedValue(undefined)
			const log = vi.fn()
			const provider = {
				context: {},
				on: vi.fn(),
				log,
				getValue: vi.fn(),
				setValues,
				contextProxy: { setValues },
				providerSettingsManager: {
					saveConfig: vi.fn().mockResolvedValue("default-id"),
					setModeConfig: vi.fn(),
					getProfile: vi.fn().mockRejectedValue(new Error("profile not found")),
					getModeConfigId: vi.fn().mockResolvedValue(undefined),
					hasConfig: vi.fn().mockResolvedValue(false),
				},
				postStateToWebview: vi.fn().mockResolvedValue(undefined),
			} as unknown as ClineProvider
			const outputChannel = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
			return { api: new API(outputChannel, provider, makeClineProviderFactory()), setValues, log }
		}

		it.each([
			["timeFormat", "24h"],
			["dateFormat", "ymd"],
			["showRelativeTimes", false],
		])("stores a valid %s = %j", async (key, value) => {
			const { api, setValues, log } = setup()

			await api.setConfiguration({ [key]: value })

			expect(setValues).toHaveBeenCalledWith({ [key]: value })
			expect(log).not.toHaveBeenCalled()
		})

		it("rejects when a setting cannot be stored, and writes nothing after the settings", async () => {
			const { api, setValues } = setup()
			setValues.mockRejectedValue(new Error("storage unavailable"))
			const provider = api["sidebarProvider"]

			await expect(api.setConfiguration({ timeFormat: "24h", currentApiConfigName: "default" })).rejects.toThrow(
				"storage unavailable",
			)

			expect(provider.providerSettingsManager.saveConfig).not.toHaveBeenCalled()
			expect(provider.postStateToWebview).not.toHaveBeenCalled()
		})

		it.each([
			["timeFormat", "13h"],
			["dateFormat", "dd/mm"],
			["showRelativeTimes", "yes"],
		])("ignores an invalid %s = %j, and keeps the other values", async (key, value) => {
			const { api, setValues, log } = setup()

			// A hand-written value that the typed signature does not allow.
			await api.setConfiguration({ [key]: value, soundEnabled: true } as unknown as RooCodeSettings)

			expect(setValues).toHaveBeenCalledWith({ soundEnabled: true })
			expect(log).toHaveBeenCalledWith(`[setConfiguration] Ignored an invalid value for ${key}`)
		})
	})
})
