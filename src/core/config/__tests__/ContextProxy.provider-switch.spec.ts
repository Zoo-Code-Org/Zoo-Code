import { z } from "zod"
import { MimoHandler } from "../../../api/providers/mimo"
import { NOT_PROVIDED } from "../../../api/providers/constants"
import { flushMacrotasks } from "../../../test-utils/timers"
import { providerIdentifiers, providerSettingsSchema } from "@roo-code/types"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { ContextProxy, ProviderSettingsConflictError, SettingsWriteError } from "../ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY, LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../activeProviderSettings"

vi.mock("../../../api/providers/utils/timeout-config", () => ({ getApiRequestTimeout: () => 300000 }))

vi.mock("vscode", () => ({ ExtensionMode: { Development: 1, Production: 2, Test: 3 } }))
const recordSchema = z.object({ values: providerSettingsSchema })

async function setup() {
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

describe("provider snapshot isolation", () => {
	it.each([undefined, "new-key"])(
		"replaces a profile without inheriting omitted credentials: %s",
		async (openAiApiKey) => {
			const { proxy, context, replacement } = await setup()
			await proxy.setProviderSettings({ ...replacement, openAiApiKey }, "replacement")
			const reopened = new ContextProxy(context)
			await reopened.initialize()
			for (const reader of [proxy, reopened]) {
				expect(reader.getProviderSettings()).toMatchObject({
					openAiBaseUrl: replacement.openAiBaseUrl,
					openAiApiKey,
				})
				expect(reader.getGlobalState("currentApiConfigName")).toBe("replacement")
			}
			expect(proxy.getSecret("openRouterImageApiKey")).toBe("global-key")
			expect(proxy.getSecret("codeIndexOpenAiKey")).toBe("index-key")
		},
	)
	it("keeps the old complete profile if a snapshot store fails", async () => {
		const { proxy, context, store, original, replacement } = await setup()
		store.mockRejectedValueOnce(new Error("store unavailable"))
		await expect(proxy.setProviderSettings(replacement, "replacement")).rejects.toThrow("store unavailable")
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(proxy.getProviderSettings()).toMatchObject(original)
		expect(proxy.getGlobalState("currentApiConfigName")).toBe("original")
		expect(reopened.getProviderSettings()).toMatchObject(original)
	})
	it("reports a failed active-record reset and keeps the prior complete durable snapshot", async () => {
		const { proxy, context, store, original } = await setup()
		const failure = new Error("active record reset failed")
		store.mockRejectedValueOnce(failure)
		await expect(proxy.resetAllState()).rejects.toBe(failure)
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getProviderSettings()).toMatchObject(original)
		expect(reopened.getGlobalState("currentApiConfigName")).toBe("original")
	})
	it("reports every provider field as failed when an independent global write succeeds", async () => {
		const { proxy, context, store, original, replacement } = await setup()
		const failure = new Error("active record write failed")
		store.mockRejectedValueOnce(failure)
		let result: unknown
		try {
			await proxy.setValues({
				openAiBaseUrl: replacement.openAiBaseUrl,
				openAiApiKey: replacement.openAiApiKey,
				currentApiConfigName: "replacement",
				language: "fr",
			})
		} catch (error) {
			result = error
		}
		expect(result).toBeInstanceOf(SettingsWriteError)
		expect(result).toMatchObject({
			failed: ["openAiBaseUrl", "openAiApiKey", "currentApiConfigName"],
			committed: ["language"],
			cause: failure,
		})
		expect(proxy.getProviderSettings()).toMatchObject(original)
		expect(proxy.getGlobalState("currentApiConfigName")).toBe("original")
		expect(proxy.getGlobalState("language")).toBe("fr")
		expect(context.globalState.update).toHaveBeenCalledWith("language", "fr")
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
		await expect(proxy.resetAllState()).rejects.toThrow("legacy cleanup failed")
		const fresh = new ContextProxy(context)
		await fresh.initialize()
		for (const reader of [proxy, fresh]) {
			expect(reader.getSecret("openAiApiKey")).toBeUndefined()
			expect(reader.getProviderSettings().apiProvider).toBeUndefined()
		}
	})

	it("publishes no partial profile while persistence is pending", async () => {
		const { proxy, context, store, storedSecrets, original, replacement } = await setup()
		const blocked = gate()
		store.mockImplementation(async (key, value) => {
			if (key === ACTIVE_PROVIDER_SECRET_KEY) {
				blocked.entered()
				await blocked.pending
			}
			storedSecrets.set(key, value)
		})
		const switching = proxy.setProviderSettings(replacement, "replacement")
		await blocked.reached
		try {
			expect(proxy.getProviderSettings()).toMatchObject(original)
			const other = new ContextProxy(context)
			await other.initialize()
			expect(other.getProviderSettings()).toMatchObject(original)
		} finally {
			blocked.release()
		}
		await switching
		expect(proxy.getProviderSettings()).toMatchObject(replacement)
	})
	it("keeps each window's snapshot when another window switches and secrets refresh", async () => {
		const { proxy: first, context, original, replacement } = await setup()
		const second = new ContextProxy(context)
		await second.initialize()
		await second.setProviderSettings(replacement, "replacement")
		await second.storeSecret("codeIndexOpenAiKey", "updated-global-index-key")
		await first.refreshSecrets()
		expect(first.getSecret("codeIndexOpenAiKey")).toBe("updated-global-index-key")
		expect(first.getProviderSettings()).toMatchObject(original)
		expect(first.getValues()).toMatchObject(original)
		expect(first.getGlobalState("openAiBaseUrl")).toBe(original.openAiBaseUrl)
		expect(first.getValue("openAiApiKey")).toBe(original.openAiApiKey)
		expect(first.getSecret("openAiApiKey")).toBe(original.openAiApiKey)
		expect(second.getProviderSettings()).toMatchObject(replacement)
	})
	it("rejects a stale complete profile commit across windows", async () => {
		const { proxy: first, context, store, storedSecrets, replacement } = await setup()
		const second = new ContextProxy(context)
		await second.initialize()
		const blocked = gate()
		store.mockImplementation(async (key, value) => {
			if (
				key === ACTIVE_PROVIDER_SECRET_KEY &&
				recordSchema.parse(JSON.parse(value)).values.openAiApiKey === "key-a"
			) {
				blocked.entered()
				await blocked.pending
			}
			storedSecrets.set(key, value)
		})
		const a = { ...replacement, openAiBaseUrl: "https://a.example/v1", openAiApiKey: "key-a" }
		const b = { ...replacement, openAiBaseUrl: "https://b.example/v1", openAiApiKey: "key-b" }
		const writing = first.setProviderSettings(a, "a")
		await blocked.reached
		const secondWriting = second.setProviderSettings(b, "b")
		const rejected = expect(secondWriting).rejects.toThrow("another window")
		blocked.release()
		await rejected
		await writing
		expect(first.getProviderSettings()).toMatchObject(a)
		expect(second.getGlobalState("currentApiConfigName")).toBe("original")
		await second.initialize()
		await second.setProviderSettings(b, "b")
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getProviderSettings()).toMatchObject(b)
		expect(reopened.getGlobalState("currentApiConfigName")).toBe("b")
	})
	it.each(
		[false, true].flatMap((reverse) =>
			[false, true].flatMap((keyA) => [false, true].map((keyB) => ({ reverse, keyA, keyB }))),
		),
	)("preserves snapshot provenance across write orders: %j", async ({ reverse, keyA, keyB }) => {
		const { proxy: first, context } = await setup()
		const second = new ContextProxy(context)
		await second.initialize()
		const intents = [
			{
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://a.example/v1",
				openAiApiKey: keyA ? "a" : undefined,
			},
			{
				apiProvider: providerIdentifiers.openai,
				openAiBaseUrl: "https://b.example/v1",
				openAiApiKey: keyB ? "b" : undefined,
			},
		]
		const windows = [first, second]
		const order = reverse ? [1, 0] : [0, 1]
		for (const index of order) {
			await windows[index].initialize()
			await windows[index].setProviderSettings(intents[index])
		}
		for (const window of windows) await window.refreshSecrets()
		for (const index of [0, 1]) expect(windows[index].getProviderSettings()).toMatchObject(intents[index])
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getProviderSettings()).toMatchObject(intents[order[1]])
	})

	it.each(["rotation", "reset"])("rejects a stale patch after another window's %s", async (change) => {
		const { proxy: first, context } = await setup()
		const second = new ContextProxy(context)
		await second.initialize()
		if (change === "rotation") await second.storeSecret("openAiApiKey", "rotated-key")
		else await second.resetAllState()
		await expect(first.updateGlobalState("modelTemperature", 0)).rejects.toThrow("another window")
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getSecret("openAiApiKey")).toBe(change === "rotation" ? "rotated-key" : undefined)
		expect(reopened.getGlobalState("modelTemperature")).toBeUndefined()
	})

	it("rejects stale edits even when a key changes back to the same value", async () => {
		const { proxy: first, context, original } = await setup()
		const second = new ContextProxy(context)
		await second.initialize()
		await second.storeSecret("openAiApiKey", "temporary-key")
		await second.storeSecret("openAiApiKey", original.openAiApiKey)
		await expect(first.updateGlobalState("modelTemperature", 0)).rejects.toThrow("another window")
	})
	it("accepts only one concurrent patch from a shared revision", async () => {
		const { proxy: first, context, original } = await setup()
		const second = new ContextProxy(context)
		await second.initialize()
		const results = await Promise.allSettled([
			first.updateGlobalState("modelTemperature", 0.2),
			second.updateGlobalState("modelTemperature", 1),
		])
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
		expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
		const rejected = results.find((result) => result.status === "rejected")
		if (rejected?.status === "rejected") expect(rejected.reason).toBeInstanceOf(ProviderSettingsConflictError)
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getProviderSettings()).toMatchObject(original)
		expect(reopened.getGlobalState("modelTemperature")).toBe(0.2)
	})
	it.each(["missing", "invalid", "unreadable"])(
		"does not overwrite a %s canonical record with a patch",
		async (status) => {
			const { proxy, context, storedSecrets, store, original } = await setup()
			store.mockClear()
			if (status === "missing") storedSecrets.delete(ACTIVE_PROVIDER_SECRET_KEY)
			else if (status === "invalid") storedSecrets.set(ACTIVE_PROVIDER_SECRET_KEY, "broken")
			else
				vi.mocked(context.secrets.get).mockImplementation(async (key) => {
					if (key === ACTIVE_PROVIDER_SECRET_KEY) throw new Error("storage unavailable")
					return storedSecrets.get(key)
				})
			await expect(proxy.updateGlobalState("modelTemperature", 0)).rejects.toThrow()
			expect(store).not.toHaveBeenCalled()
			expect(proxy.getProviderSettings()).toMatchObject(original)
		},
	)
	it("rejects the second legacy window's patch after the first creates the canonical record", async () => {
		const { context, storedSecrets, original } = await setup()
		storedSecrets.delete(ACTIVE_PROVIDER_SECRET_KEY)
		storedSecrets.set(
			LEGACY_PROVIDER_PROFILES_SECRET_KEY,
			JSON.stringify({
				currentApiConfigName: "legacy",
				apiConfigs: { legacy: original },
			}),
		)
		const first = new ContextProxy(context)
		const second = new ContextProxy(context)
		await Promise.all([first.initialize(), second.initialize()])
		await first.updateGlobalState("modelTemperature", 0.2)
		await expect(second.updateGlobalState("modelTemperature", 1)).rejects.toThrow("another window")
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getGlobalState("modelTemperature")).toBe(0.2)
		expect(reopened.getProviderSettings()).toMatchObject(original)
	})

	it.each(["invalid", "unreadable"])(
		"preserves an initially %s active record when a partial edit is attempted",
		async (status) => {
			const { context, storedSecrets, store, original } = await setup()
			if (status === "invalid")
				storedSecrets.set(ACTIVE_PROVIDER_SECRET_KEY, JSON.stringify({ version: 2, values: original }))
			const previousRecord = storedSecrets.get(ACTIVE_PROVIDER_SECRET_KEY)
			let failedRead = false
			vi.mocked(context.secrets.get).mockImplementation(async (key) => {
				if (status === "unreadable" && key === ACTIVE_PROVIDER_SECRET_KEY && !failedRead) {
					failedRead = true
					throw new Error("temporary storage failure")
				}
				return storedSecrets.get(key)
			})
			const proxy = new ContextProxy(context)
			await proxy.initialize()
			store.mockClear()
			await expect(proxy.updateGlobalState("modelTemperature", 0)).rejects.toThrow("could not be loaded")
			expect(store).not.toHaveBeenCalled()
			expect(storedSecrets.get(ACTIVE_PROVIDER_SECRET_KEY)).toBe(previousRecord)
		},
	)

	it("repairs an invalid record through a complete profile replacement before accepting patches", async () => {
		const { context, storedSecrets, replacement } = await setup()
		storedSecrets.set(ACTIVE_PROVIDER_SECRET_KEY, "invalid record")
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		await proxy.setProviderSettings(replacement, "repaired")
		await proxy.updateGlobalState("modelTemperature", 0.2)
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getProviderSettings()).toMatchObject({ ...replacement, modelTemperature: 0.2 })
		expect(reopened.getGlobalState("currentApiConfigName")).toBe("repaired")
	})

	it.each(
		["canonical", "legacy"].flatMap((authority) =>
			[undefined, "different-key", "legacy-key"].map((mimoApiKey) => ({ authority, mimoApiKey })),
		),
	)("clears plaintext only with the same key in a complete profile: %j", async ({ authority, mimoApiKey }) => {
		const { context, storedSecrets } = await setup()
		const globals = new Map<string, unknown>([["mimoApiKey", "legacy-key"]])
		vi.mocked(context.globalState.get).mockImplementation((key) => globals.get(key))
		vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
			globals.set(key, value)
		})
		const values = {
			apiProvider: providerIdentifiers.mimo,
			mimoBaseUrl: "https://token-plan-cn.xiaomimimo.com/v1",
			mimoApiKey,
		}
		if (authority === "canonical")
			storedSecrets.set(ACTIVE_PROVIDER_SECRET_KEY, JSON.stringify({ version: 1, values }))
		else {
			storedSecrets.delete(ACTIVE_PROVIDER_SECRET_KEY)
			storedSecrets.set(
				LEGACY_PROVIDER_PROFILES_SECRET_KEY,
				JSON.stringify({ currentApiConfigName: "legacy", apiConfigs: { legacy: values } }),
			)
		}
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		expect(proxy.getSecret("mimoApiKey")).toBe(mimoApiKey)
		expect(globals.get("mimoApiKey")).toBe(mimoApiKey === "legacy-key" ? undefined : "legacy-key")
		expect(storedSecrets.get("mimoApiKey")).toBe("legacy-key")
		const handler = new MimoHandler(proxy.getProviderSettings())
		expect(handler["client"].apiKey).toBe(mimoApiKey ?? NOT_PROVIDED)
		expect(handler["client"].baseURL).toBe("https://token-plan-cn.xiaomimimo.com/v1")
	})
	it("completes plaintext cleanup after an explicit complete MiMo profile save", async () => {
		const { context, storedSecrets } = await setup()
		const globals = new Map<string, unknown>([["mimoApiKey", "legacy-key"]])
		vi.mocked(context.globalState.get).mockImplementation((key) => globals.get(key))
		vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
			globals.set(key, value)
		})
		storedSecrets.delete(ACTIVE_PROVIDER_SECRET_KEY)
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		expect(proxy.getSecret("mimoApiKey")).toBeUndefined()
		expect(globals.get("mimoApiKey")).toBe("legacy-key")
		await proxy.setProviderSettings(
			{
				apiProvider: providerIdentifiers.mimo,
				mimoBaseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
				mimoApiKey: "legacy-key",
			},
			"confirmed",
		)
		expect(globals.get("mimoApiKey")).toBeUndefined()
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		const handler = new MimoHandler(reopened.getProviderSettings())
		expect(handler["client"].apiKey).toBe("legacy-key")
		expect(handler["client"].baseURL).toBe("https://token-plan-sgp.xiaomimimo.com/v1")
	})

	it("retains the recovery key when another provider has an inactive MiMo field", async () => {
		const { context, storedSecrets } = await setup()
		const globals = new Map<string, unknown>([["mimoApiKey", "legacy-key"]])
		vi.mocked(context.globalState.get).mockImplementation((key) => globals.get(key))
		vi.mocked(context.globalState.update).mockImplementation(async (key, value) => {
			globals.set(key, value)
		})
		storedSecrets.set(
			ACTIVE_PROVIDER_SECRET_KEY,
			JSON.stringify({
				version: 1,
				values: { apiProvider: providerIdentifiers.openai, mimoApiKey: "legacy-key" },
			}),
		)
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(globals.get("mimoApiKey")).toBe("legacy-key")
		expect(storedSecrets.get("mimoApiKey")).toBe("legacy-key")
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
		await flushMacrotasks()
		expect(resetDone).toBe(false)
		backup.release()
		await Promise.all([initialize, reset])
		expect(globals.get("mimoApiKey")).toBeUndefined()
		expect(storedSecrets.get("mimoApiKey")).toBeUndefined()
		const finalReader = new ContextProxy(context)
		await finalReader.initialize()
		expect(finalReader.getSecret("mimoApiKey")).toBeUndefined()
		expect(finalReader.getProviderSettings().apiProvider).toBeUndefined()
	})

	it("commits provider patches together and preserves omitted fields", async () => {
		const { proxy, context, replacement } = await setup()
		await proxy.setValues({ ...replacement, currentApiConfigName: "patched" })
		await proxy.setValue("openAiApiKey", "rotated-key")
		await proxy.updateGlobalState("modelTemperature", 0)
		await proxy.storeSecret("openAiApiKey", "final-key")
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getProviderSettings()).toMatchObject({
			...replacement,
			modelTemperature: 0,
			openAiApiKey: "final-key",
		})
		expect(reopened.getGlobalState("currentApiConfigName")).toBe("patched")
	})
	it("owns submitted objects and never returns mutable snapshot references", async () => {
		const { proxy, replacement } = await setup()
		const values = { ...replacement, openAiHeaders: { "X-Test": "original" } }
		const pending = proxy.setProviderSettings(values)
		values.openAiHeaders["X-Test"] = "changed"
		await pending
		const read = proxy.getGlobalState("openAiHeaders")
		expect(read).toEqual({ "X-Test": "original" })
		if (read) read["X-Test"] = "mutated"
		expect(proxy.getProviderSettings().openAiHeaders).toEqual({ "X-Test": "original" })
		expect(proxy.getGlobalState("currentApiConfigName")).toBe("original")
	})
	it("holds the shared lock until a failed reset's canonical store settles", async () => {
		const { proxy: first, context, storedSecrets, store, replacement } = await setup()
		const second = new ContextProxy(context)
		await second.initialize()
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
		const resetResult = expect(resetting).rejects.toThrow("global reset failed")
		await blocked.reached
		let secondSettled = false
		const writing = second.setProviderSettings(replacement)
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
		const writing = proxy.setProviderSettings(replacement)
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
