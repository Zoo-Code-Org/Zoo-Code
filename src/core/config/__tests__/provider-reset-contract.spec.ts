import { replaceProviderSettings } from "../../../test-utils/providerSettings"
vi.mock("../providerSettingsLock", async () => {
	const { makeProviderStorageMock } = await import("../../../test-utils/providerStorage")
	return makeProviderStorageMock()
})
vi.mock("../activeProviderSettings", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../activeProviderSettings")>()
	return { ...actual, getActiveProviderSecretKey: () => actual.ACTIVE_PROVIDER_SECRET_KEY }
})
import { z } from "zod"
import { flushMacrotasks } from "../../../test-utils/timers"
import { providerIdentifiers, providerSettingsSchema, SECRET_STATE_KEYS, GLOBAL_SECRET_KEYS } from "@roo-code/types"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { ContextProxy, ProviderSettingsConflictError } from "../ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY, LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../activeProviderSettings"

vi.mock("../../../api/providers/utils/timeout-config", () => ({ getApiRequestTimeout: () => 300000 }))

vi.mock("vscode", () => ({ ExtensionMode: { Development: 1, Production: 2, Test: 3 } }))
const recordSchema = z.object({ values: providerSettingsSchema })

async function setup(seedActive = true) {
	const context = makeExtensionContext()
	const storedSecrets = new Map<string, string>()
	const store = vi.mocked(context.secrets.store).mockImplementation(async (key, value) => {
		storedSecrets.set(key, value)
	})
	vi.mocked(context.secrets.delete).mockImplementation(async (key) => {
		storedSecrets.delete(key)
	})
	vi.mocked(context.secrets.get).mockImplementation(async (key) => storedSecrets.get(key))
	const proxy = new ContextProxy(context)
	await proxy.initialize()
	const original = {
		apiProvider: providerIdentifiers.openai,
		openAiBaseUrl: "https://old.example/v1",
		openAiApiKey: "old-key",
	}
	const replacement = { ...original, openAiBaseUrl: "https://new.example/v1", openAiApiKey: "new-key" }
	if (seedActive)
		await proxy.setValues({
			...original,
			currentApiConfigName: "original",
			openRouterImageApiKey: "global-key",
			codeIndexOpenAiKey: "index-key",
		})
	return { proxy, context, storedSecrets, store, original, replacement }
}

function gate() {
	let release = () => {}
	let entered = () => {}
	const reached = new Promise<void>((resolve) => {
		entered = resolve
	})
	const pending = new Promise<void>((resolve) => {
		release = resolve
	})
	return { release: () => release(), entered: () => entered(), reached, pending }
}

describe("provider reset contract", () => {
	it("reports a failed active-record reset and keeps the prior complete durable snapshot", async () => {
		const { proxy, context, store, original } = await setup()
		const failure = new Error("active record reset failed")
		store.mockRejectedValueOnce(failure)
		await expect(proxy.resetAllState()).rejects.toBe(failure)
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(proxy.getProviderSettings()).toMatchObject(original)
		expect(proxy.getGlobalState("currentApiConfigName")).toBe("original")
		expect(reopened.getProviderSettings().apiProvider).toBeUndefined()
		await expect(reopened.updateGlobalState("modelTemperature", 0)).rejects.toThrow("could not be loaded")
	})
	it("does not delete recovery data when the reset tombstone cannot be stored", async () => {
		const { proxy, context, store, storedSecrets } = await setup()
		storedSecrets.set("mimoApiKey", "legacy-backup")
		store.mockRejectedValueOnce(new Error("reset unavailable"))
		vi.mocked(context.secrets.delete).mockClear()
		vi.mocked(context.globalState.update).mockClear()
		await expect(proxy.resetAllState()).rejects.toThrow("reset unavailable")
		expect(context.secrets.delete).not.toHaveBeenCalled()
		expect(context.globalState.update).not.toHaveBeenCalled()
		expect(storedSecrets.get("mimoApiKey")).toBe("legacy-backup")
	})
	it("keeps the durable and local active profile empty when later reset cleanup fails", async () => {
		const { proxy, context } = await setup()
		vi.mocked(context.secrets.delete).mockRejectedValueOnce(new Error("legacy cleanup failed"))
		await expect(proxy.resetAllState()).rejects.toMatchObject({
			cause: expect.objectContaining({ message: "legacy cleanup failed" }),
		})
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		for (const reader of [proxy, fresh]) {
			expect(reader.getSecret("openAiApiKey")).toBeUndefined()
			expect(reader.getProviderSettings().apiProvider).toBeUndefined()
		}
		for (const key of [...SECRET_STATE_KEYS, ...GLOBAL_SECRET_KEYS]) {
			expect(context.secrets.delete).toHaveBeenCalledWith(key)
		}
		await expect(proxy.resetAllState()).resolves.toBeUndefined()
		expect(proxy.getProviderSettings().apiProvider).toBeUndefined()
	})
	it("waits for an in-flight legacy backup before reset clears every recovery copy", async () => {
		const { proxy, context, storedSecrets, store } = await setup()
		const globals = new Map<string, unknown>([["mimoApiKey", "legacy-key"]])
		vi.mocked(context.globalState.get).mockImplementation((key) => globals.get(key))
		vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
			globals.set(key, value)
		})
		const backup = gate()
		store.mockImplementation(async (key, value) => {
			if (key === "mimoApiKey") {
				backup.entered()
				await backup.pending
			}
			storedSecrets.set(key, value)
		})
		const reopened = new ContextProxy(context)
		const initialize = reopened.initialize()
		await backup.reached
		let resetDone = false
		const reset = proxy.resetAllState().then(() => {
			resetDone = true
		})
		try {
			await flushMacrotasks()
			expect(resetDone).toBe(false)
		} finally {
			backup.release()
			await Promise.allSettled([initialize, reset])
		}
		await Promise.all([initialize, reset])
		expect(globals.get("mimoApiKey")).toBeUndefined()
		expect(storedSecrets.get("mimoApiKey")).toBeUndefined()
		const finalReader = new ContextProxy(context)
		await finalReader.initialize()
		expect(finalReader.getSecret("mimoApiKey")).toBeUndefined()
		expect(finalReader.getProviderSettings().apiProvider).toBeUndefined()
	})
	it("holds the shared lock until a failed reset's canonical store settles", async () => {
		const { proxy: first, context, storedSecrets, store, replacement } = await setup()
		const second = new ContextProxy(context)
		const blocked = gate()
		store.mockImplementation(async (key, value) => {
			if (
				key === ACTIVE_PROVIDER_SECRET_KEY &&
				Object.keys(recordSchema.parse(JSON.parse(value)).values).length === 0
			) {
				blocked.entered()
				await blocked.pending
			}
			storedSecrets.set(key, value)
		})
		vi.mocked(context.globalState.update).mockRejectedValueOnce(new Error("global reset failed"))
		const resetting = first.resetAllState()
		const resetResult = expect(resetting).rejects.toMatchObject({
			name: "ProviderSettingsResetCleanupError",
			cause: expect.objectContaining({ message: "global reset failed" }),
		})
		await blocked.reached
		// Observe the pending reservation so recovery passes preflight and must wait for the actual store.
		await second.initialize()
		let secondSettled = false
		const writing = replaceProviderSettings(second, replacement)
		void writing.then(
			() => {
				secondSettled = true
			},
			() => {
				secondSettled = true
			},
		)
		try {
			await flushMacrotasks()
			expect(secondSettled).toBe(false)
		} finally {
			blocked.release()
		}
		await resetResult
		await expect(writing).rejects.toThrow(ProviderSettingsConflictError)
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getSecret("openAiApiKey")).toBeUndefined()
	})
	it("does not resurrect a pending snapshot after reset", async () => {
		const { proxy, context, store, storedSecrets, replacement } = await setup()
		const blocked = gate()
		store.mockImplementation(async (key, value) => {
			if (key === ACTIVE_PROVIDER_SECRET_KEY) {
				blocked.entered()
				await blocked.pending
			}
			storedSecrets.set(key, value)
		})
		const writing = replaceProviderSettings(proxy, replacement)
		await blocked.reached
		storedSecrets.set(
			LEGACY_PROVIDER_PROFILES_SECRET_KEY,
			JSON.stringify({ currentApiConfigName: "legacy", apiConfigs: { legacy: replacement } }),
		)
		const reset = proxy.resetAllState()
		blocked.release()
		await Promise.all([writing, reset])
		expect(recordSchema.parse(JSON.parse(storedSecrets.get(ACTIVE_PROVIDER_SECRET_KEY) ?? "null")).values).toEqual(
			{},
		)
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getProviderSettings().openAiApiKey).toBeUndefined()
	})
})
