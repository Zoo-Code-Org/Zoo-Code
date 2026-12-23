import { replaceProviderSettings } from "../../../test-utils/providerSettings"
vi.mock("../providerSettingsLock", async () => {
	const { makeProviderStorageMock } = await import("../../../test-utils/providerStorage")
	return makeProviderStorageMock()
})
vi.mock("../activeProviderSettings", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../activeProviderSettings")>()
	return { ...actual, getActiveProviderSecretKey: () => actual.ACTIVE_PROVIDER_SECRET_KEY }
})
import { providerIdentifiers } from "@roo-code/types"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { ContextProxy } from "../ContextProxy"
import { LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../activeProviderSettings"

vi.mock("vscode", () => ({ ExtensionMode: { Development: 1, Production: 2, Test: 3 } }))

it.each([
	{ binding: "unbound", key: "recovery", failure: false, retained: true },
	{ binding: "matched", key: "recovery", failure: false, retained: false },
	{ binding: "mismatch", key: "other", failure: false, retained: true },
	{ binding: "unreadable", key: "recovery", failure: false, retained: true },
	{ binding: "matched", key: "recovery", failure: true, retained: true },
])(
	"retains the recovery source until verified inclusion: $binding / $failure",
	async ({ binding, key, failure, retained }) => {
		const context = makeExtensionContext()
		const state = new Map<string, unknown>([["mimoApiKey", "recovery"]])
		const secrets = new Map<string, string>()
		if (binding !== "unbound")
			secrets.set(
				LEGACY_PROVIDER_PROFILES_SECRET_KEY,
				JSON.stringify({
					currentApiConfigName: "mimo",
					apiConfigs: { mimo: { apiProvider: providerIdentifiers.mimo, mimoApiKey: key } },
				}),
			)
		vi.mocked(context.globalState.get).mockImplementation((key) => state.get(key))
		vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
			state.set(key, value)
		})
		vi.mocked(context.secrets.get).mockImplementation(async (key) => {
			if (binding === "unreadable" && key === LEGACY_PROVIDER_PROFILES_SECRET_KEY) throw new Error("unreadable")
			return secrets.get(key)
		})
		vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
			if (failure) throw new Error("failed write")
			secrets.set(key, value)
		})
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		expect(state.get("mimoApiKey")).toBe(retained ? "recovery" : undefined)
		if (binding === "unbound" || binding === "unreadable")
			expect(proxy.getProviderSettings().mimoApiKey).toBeUndefined()
		if (!failure) expect(secrets.get("mimoApiKey")).toBe("recovery")
	},
)

it.each(
	[providerIdentifiers.mimo, providerIdentifiers.anthropic].flatMap((apiProvider) =>
		[false, true].map((failure) => ({ apiProvider, failure })),
	),
)("cleans up only after a matching MiMo save: $apiProvider / $failure", async ({ apiProvider, failure }) => {
	const context = makeExtensionContext()
	const state = new Map<string, unknown>([["mimoApiKey", "recovery"]])
	const secrets = new Map<string, string>()
	vi.mocked(context.globalState.get).mockImplementation((key) => state.get(key))
	vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
		state.set(key, value)
	})
	vi.mocked(context.secrets.get).mockImplementation(async (key) => secrets.get(key))
	vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		secrets.set(key, value)
	})
	const proxy = new ContextProxy(context)
	await proxy.initialize()
	expect(state.get("mimoApiKey")).toBe("recovery")
	if (failure) vi.mocked(context.secrets.store).mockRejectedValueOnce(new Error("active write failed"))
	const save = replaceProviderSettings(proxy, { apiProvider, mimoApiKey: "recovery" }, "selected")
	if (failure) await expect(save).rejects.toThrow("active write failed")
	else await save
	expect(state.get("mimoApiKey")).toBe(!failure && apiProvider === providerIdentifiers.mimo ? undefined : "recovery")
	expect(secrets.get("mimoApiKey")).toBe("recovery")
})

it("retains plaintext when the initial MiMo secret read fails", async () => {
	const context = makeExtensionContext()
	const state = new Map<string, unknown>([["mimoApiKey", "recovery"]])
	vi.mocked(context.globalState.get).mockImplementation((key) => state.get(key))
	let failedRead = false
	vi.mocked(context.secrets.get).mockImplementation(async (key) => {
		if (key === "mimoApiKey" && !failedRead) {
			failedRead = true
			throw new Error("locked")
		}
		return undefined
	})
	const proxy = new ContextProxy(context)
	await expect(proxy.initialize()).resolves.toBeUndefined()
	expect(state.get("mimoApiKey")).toBe("recovery")
	expect(context.secrets.store).not.toHaveBeenCalledWith("mimoApiKey", expect.anything())
	expect(context.globalState.update).not.toHaveBeenCalledWith("mimoApiKey", undefined)
})
