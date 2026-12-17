import { z } from "zod"
import { providerIdentifiers, providerSettingsSchema } from "@roo-code/types"
import { makeExtensionContext } from "../../../test-utils/vscode"
import { ContextProxy } from "../ContextProxy"
import { ACTIVE_PROVIDER_SECRET_KEY, LEGACY_PROVIDER_PROFILES_SECRET_KEY } from "../activeProviderSettings"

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
	it("cannot persist a mixed pair when two windows commit in reverse order", async () => {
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
		try {
			await second.setProviderSettings(b, "b")
		} finally {
			blocked.release()
		}
		await writing
		expect(first.getProviderSettings()).toMatchObject(a)
		expect(second.getProviderSettings()).toMatchObject(b)
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getProviderSettings()).toMatchObject(a)
		expect(reopened.getGlobalState("currentApiConfigName")).toBe("a")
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
		for (const index of order) await windows[index].setProviderSettings(intents[index])
		for (const window of windows) await window.refreshSecrets()
		for (const index of [0, 1]) expect(windows[index].getProviderSettings()).toMatchObject(intents[index])
		const reopened = new ContextProxy(context)
		await reopened.initialize()
		expect(reopened.getProviderSettings()).toMatchObject(intents[order[1]])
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
