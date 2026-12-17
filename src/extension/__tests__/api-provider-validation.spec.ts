import type * as vscode from "vscode"
import { providerIdentifiers, retiredProviderIdentifiers, type RooCodeSettings } from "@roo-code/types"
import { API } from "../api"
import { ContextProxy } from "../../core/config/ContextProxy"
import { ProviderSettingsManager } from "../../core/config/ProviderSettingsManager"
import { ACTIVE_PROVIDER_SECRET_KEY } from "../../core/config/activeProviderSettings"
import type { ClineProvider } from "../../core/webview/ClineProvider"
import { makeExtensionContext } from "../../test-utils/vscode"
import { makeClineProviderFactory } from "../../test-utils/provider"

vi.mock("@roo-code/ipc", () => ({ IpcServer: class {} }))

async function setup() {
	const context = makeExtensionContext()
	const secrets = new Map<string, string>()
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
		secrets.delete(key)
	})
	const proxy = new ContextProxy(context)
	await proxy.initialize()
	const original = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://original.example/v1",
		openAiApiKey: "original-key",
	}
	await proxy.setProviderSettings(original, "original")
	const manager = new ProviderSettingsManager(context)
	await manager.initialize()
	// The API uses these public fields and event hooks; storage uses the real proxy and manager.
	const provider = {
		context,
		contextProxy: proxy,
		providerSettingsManager: manager,
		on: vi.fn(),
		log: vi.fn(),
		setModeConfig: vi.fn(),
		postStateToWebview: vi.fn(),
	} as unknown as ClineProvider
	// The configuration API only uses appendLine on this output-channel double.
	const output = { appendLine: vi.fn() } as unknown as vscode.OutputChannel
	const api = new API(output, provider, makeClineProviderFactory())
	vi.mocked(context.secrets.store).mockClear()
	vi.mocked(context.globalState.update).mockClear()
	return { api, proxy, manager, context, secrets, original }
}

describe("API provider validation before persistence", () => {
	it.each([
		{ apiProvider: "not-a-provider" },
		{ apiProvider: retiredProviderIdentifiers.roo, apiModelId: 42 },
		{ apiProvider: providerIdentifiers.anthropic, apiKey: "key", openAiApiKey: 42 },
		{ apiProvider: providerIdentifiers.openai, openAiApiKey: 42 },
		{ apiProvider: providerIdentifiers.openai, currentApiConfigName: 42 },
	])("rejects invalid input without changing any storage: %j", async (invalid) => {
		const { api, proxy, context, secrets, original } = await setup()
		const before = new Map(secrets)
		// JavaScript callers can supply values that bypass the public TypeScript type.
		const input = { ...original, ...invalid, soundEnabled: true } as RooCodeSettings
		await expect(api.setConfiguration(input)).rejects.toThrow()
		expect(secrets).toEqual(before)
		expect(context.secrets.store).not.toHaveBeenCalled()
		expect(context.globalState.update).not.toHaveBeenCalled()
		expect(proxy.getProviderSettings()).toMatchObject(original)
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(fresh.getProviderSettings()).toMatchObject(original)
		expect(fresh.getGlobalState("currentApiConfigName")).toBe("original")
	})
	it("persists a valid profile through both stores and a fresh host", async () => {
		const { api, proxy, manager, context, secrets, original } = await setup()
		const replacement = {
			...original,
			openAiBaseUrl: "https://replacement.example/v1",
			openAiApiKey: "replacement-key",
		}
		await api.setConfiguration({ ...replacement, currentApiConfigName: "replacement", soundEnabled: true })
		expect(proxy.getProviderSettings()).toMatchObject(replacement)
		expect(await manager.getProfile({ name: "replacement" })).toMatchObject(replacement)
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		expect(fresh.getProviderSettings()).toMatchObject(replacement)
		expect(secrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBeDefined()
	})
})
